"""Provider interface shared by local models and optional cloud backends."""
from __future__ import annotations

import abc
import contextlib
import enum
import functools
import gc
import io
import threading
import time
import wave
from dataclasses import dataclass, field
from typing import BinaryIO


class Capability(str, enum.Enum):
    VOICE = "voice"
    MUSIC = "music"
    SFX = "sfx"


@dataclass(slots=True)
class VoiceInfo:
    id: str
    name: str
    description: str = ""
    cloned: bool = False


@dataclass(slots=True)
class ParamSpec:
    """Describes a tunable the UI should render for this provider."""
    name: str
    type: str                      # "float" | "int" | "str" | "bool"
    default: float | int | str | bool
    minimum: float | None = None
    maximum: float | None = None
    description: str = ""


@dataclass(slots=True)
class GenerateRequest:
    prompt: str
    capability: Capability
    voice_id: str | None = None
    seconds: float | None = None
    seed: int | None = None
    params: dict = field(default_factory=dict)


@dataclass(slots=True)
class AudioResult:
    audio: bytes            # WAV bytes
    sample_rate: int
    duration: float
    provider_id: str
    mime: str = "audio/wav"


def pcm_to_wav(samples, sample_rate: int) -> bytes:
    """Encode float32/int16 mono or (channels, n) audio as 16-bit PCM WAV.

    Accepts a numpy array or any sequence of floats in [-1, 1]. Kept here so
    every provider returns one consistent container and the browser never has
    to guess at a codec.
    """
    import numpy as np

    arr = np.asarray(samples)
    if arr.ndim == 2:                      # (channels, n) -> interleaved
        channels = arr.shape[0]
        arr = arr.T.reshape(-1)
    else:
        channels = 1
    if arr.dtype.kind == "f":
        arr = np.clip(arr, -1.0, 1.0)
        arr = (arr * 32767.0).astype(np.int16)
    elif arr.dtype != np.int16:
        arr = arr.astype(np.int16)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(arr.tobytes())
    return buf.getvalue()


class SilentOutputError(RuntimeError):
    """Raised when a model returns audio that is silent or degenerate.

    Several failure modes in this stack produce a clean exit code and unusable
    audio rather than an error: an amplitude-collapsed decode, a deprecated
    TensorRT engine noise-wash, a model loaded onto the wrong device. A caller
    polling a job would see status=done and a clip of nothing. Cheap to check,
    and it converts a confusing silent failure into a legible one.
    """


def check_audio_sane(data: bytes | BinaryIO, *, rms_floor: float = 1e-4,
                     expected_duration: float | None = None) -> None:
    """Measure signal across the whole recording without copying the full decode into memory."""
    import numpy as np

    from .. import pcm

    with wave.open(io.BytesIO(data) if isinstance(data, bytes) else data, "rb") as wf:
        pcm.check_format(wf)
        count = wf.getnframes()
        if not count:
            raise SilentOutputError("model returned zero audio frames")
        if expected_duration is not None:
            pcm.check_duration(wf, expected_duration)
        # Interleaving two different DC offsets must not manufacture a signal.
        # Accumulate per channel, including quiet passages between lines.
        total = np.zeros(wf.getnchannels())
        energy = np.zeros_like(total)
        for start in range(0, count, 65536):
            samples = pcm.samples(wf, start, min(65536, count - start)) / 32768.0
            total += samples.sum(axis=0)
            energy += np.square(samples).sum(axis=0)

    rms = float(np.sqrt(energy.mean() / count))
    if rms < rms_floor:
        raise SilentOutputError(f"output is effectively silent (rms={rms:.2e} < {rms_floor:.0e})")
    variance = energy / count - np.square(total / count)
    peak_std = float(np.sqrt(max(0.0, float(variance.max()))))
    if peak_std < rms_floor:
        raise SilentOutputError(f"output is a constant signal (std={peak_std:.2e})")


def wav_duration(data: bytes) -> float:
    with wave.open(io.BytesIO(data), "rb") as wf:
        frames = wf.getnframes()
        rate = wf.getframerate() or 1
    return frames / rate


# MPEG audio Layer III tables, indexed by the frame header's fields.
_MP3_RATES = {3: (44100, 48000, 32000), 2: (22050, 24000, 16000), 0: (11025, 12000, 8000)}
_MP3_KBPS = {
    3: (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320),     # MPEG-1
    2: (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160),        # MPEG-2 and 2.5
}


def _check_mp3_totals(header: bytes, frames: int, size: int) -> None:
    # Losing an entire final frame leaves a perfectly parseable prefix.
    # The optional Xing/Info counts exclude the tag frame from the audio
    # frame count, but include it in the byte count. Neither includes ID3.
    mono = header[3] >> 6 == 3
    mpeg1 = header[1] >> 3 & 3 == 3
    offset = 4 + ((17 if mono else 32) if mpeg1 else (9 if mono else 17))
    if header[offset:offset + 4] not in (b"Xing", b"Info"):
        return
    flags = int.from_bytes(header[offset + 4:offset + 8], "big")
    pos = offset + 8
    for bit, expected in ((1, frames - 1), (2, size)):
        if flags & bit:
            if pos + 4 > len(header) or int.from_bytes(header[pos:pos + 4], "big") != expected:
                raise ValueError("incomplete MP3 stream")
            pos += 4


def mp3_duration(data: bytes, *, strict: bool = False, check_totals: bool = False) -> float:
    """Length of an MP3 (MPEG Layer III) stream, by walking its frame headers.

    Stdlib only: the usual library for this (mutagen) is GPL. Skips an ID3v2
    tag and any junk before the first frame, then sums samples-per-frame over
    every frame, so constant and variable bitrates both measure exactly. A
    Xing/Info header frame counts as one frame (~26 ms), well inside what a
    timeline can show. Raises ValueError if there are no frames at all.
    """
    pos = 0
    if data[:3] == b"ID3" and len(data) >= 10:
        size = (data[6] & 0x7F) << 21 | (data[7] & 0x7F) << 14 | (data[8] & 0x7F) << 7 | (data[9] & 0x7F)
        pos = 10 + size + (10 if data[5] & 0x10 else 0)       # footer flag

    start = pos
    first_frame = b""
    seconds = 0.0
    frames = 0
    audio_end = len(data)
    end = len(data) - 4
    while pos <= end:
        if strict and len(data) - pos == 128 and data[pos:pos + 3] == b"TAG":
            audio_end = pos
            pos += 128  # trailing ID3v1 tag
            break
        b1, b2 = data[pos + 1], data[pos + 2]
        version, layer = (b1 >> 3) & 0x3, (b1 >> 1) & 0x3
        kbps_index, rate_index = b2 >> 4, (b2 >> 2) & 0x3
        if (data[pos] != 0xFF or (b1 & 0xE0) != 0xE0 or version == 1 or layer != 1
                or kbps_index in (0, 15) or rate_index == 3):
            if strict:
                raise ValueError("invalid MPEG Layer III frame")
            pos += 1                                          # not a frame header: resync
            continue
        rate = _MP3_RATES[version][rate_index]
        kbps = _MP3_KBPS[3 if version == 3 else 2][kbps_index]
        samples = 1152 if version == 3 else 576
        length = samples // 8 * kbps * 1000 // rate + ((b2 >> 1) & 0x1)
        if not frames and check_totals:
            first_frame = data[pos:pos + length]
        seconds += samples / rate
        frames += 1
        pos += length
    # Both storage and generation require complete frames. Keep the
    # permissive estimate available for callers inspecting partial data.
    if strict and pos != len(data):
        raise ValueError("incomplete MPEG Layer III frame")
    if not frames:
        raise ValueError("no MPEG Layer III frames found")
    if check_totals:
        _check_mp3_totals(first_frame, frames, audio_end - start)
    return seconds


class Provider(abc.ABC):
    """One generation backend for one capability.

    Models are loaded lazily on first generate() and may be unloaded to free
    VRAM. Implementations must tolerate load() being called repeatedly.
    """

    id: str = "unnamed"
    name: str = "Unnamed provider"
    capability: Capability = Capability.VOICE
    # Weights licence, shown in the UI. Kept deliberately explicit: several of
    # these models ship permissive CODE with non-commercial WEIGHTS.
    license: str = "unknown"
    # True for providers that run elsewhere (a cloud API). They never touch the
    # local GPU, so they skip the cross-service GPU slot.
    remote: bool = False
    requires_gpu: bool = True
    description: str = ""

    def __init__(self) -> None:
        self._model = None
        self._last_used: float = 0.0
        # Guards the check-and-load in load(), and the in-use count below. Per
        # instance, so two different models can still load in parallel.
        self._load_lock = threading.Lock()
        # Generations currently running on this provider's model.
        self._active = 0
        # Last load failure. Import checks cannot see a bad checkpoint, a
        # rejected credential or incompatible pins -- only a load attempt can --
        # so a failed load is recorded and reported until a retry succeeds.
        self._load_error: str | None = None
        self._load_failed_at = 0.0

    # -- capability reporting -------------------------------------------------
    #
    # A recorded load failure takes precedence over a provider's own checks, in
    # BOTH methods. Without it, a provider whose imports resolved but whose load
    # failed kept reporting available: discovery advertised it, default routing
    # kept choosing it, and every request re-ran the same doomed multi-GB load.
    # __init_subclass__ applies this to every override, so no provider -- present
    # or future -- has to remember to.

    def __init_subclass__(cls, **kwargs):
        super().__init_subclass__(**kwargs)
        if "available" in cls.__dict__:
            inner_available = cls.__dict__["available"]

            @functools.wraps(inner_available)
            def available(self, _inner=inner_available) -> bool:
                return self.load_failure() is None and _inner(self)

            cls.available = available
        if "unavailable_reason" in cls.__dict__:
            inner_reason = cls.__dict__["unavailable_reason"]

            @functools.wraps(inner_reason)
            def unavailable_reason(self, _inner=inner_reason) -> str:
                # Checked first: several providers derive their reason text from
                # available(), and would otherwise blame a missing dependency.
                return self.load_failure() or _inner(self)

            cls.unavailable_reason = unavailable_reason

    def load_failure(self) -> str | None:
        """The recorded load failure while its cooldown runs, else None.

        Once the cooldown (PROVIDER_RETRY_SECONDS) elapses the provider reports
        available again, so the next request retries the load: one expensive
        attempt per window rather than one per request. A successful load
        clears the record.
        """
        if self._load_error is None:
            return None
        from ..config import get_settings

        remaining = get_settings().provider_retry_seconds - (time.monotonic() - self._load_failed_at)
        if remaining <= 0:
            return None
        return f"failed to load: {self._load_error} (retrying in {remaining:.0f}s)"

    def available(self) -> bool:
        """True if this provider's dependencies and weights are usable."""
        return self.load_failure() is None

    def unavailable_reason(self) -> str:
        return self.load_failure() or ""

    def voices(self) -> list[VoiceInfo]:
        return []

    def params(self) -> list[ParamSpec]:
        return []

    # -- lifecycle ------------------------------------------------------------

    @abc.abstractmethod
    def _load(self) -> object:
        """Construct and return the underlying model. Called once, lazily."""

    def load(self) -> object:
        # Double-checked: an already-loaded model returns without touching the
        # lock. Without the lock, two jobs for the same unloaded provider (with
        # MAX_CONCURRENT_JOBS > 1) both saw None and both ran _load(), building
        # two multi-GB copies at once -- an avoidable VRAM OOM -- and caching
        # whichever finished last while the other job ran on an orphan.
        model = self._model
        if model is None:
            with self._load_lock:
                if self._model is None:
                    # Checked here, under the lock, not only in available():
                    # jobs admitted before a failure was recorded are already
                    # queued past discovery, and without this each of them
                    # re-ran the same doomed multi-GB load in turn.
                    failure = self.load_failure()
                    if failure:
                        raise RuntimeError(failure)
                    try:
                        self._model = self._load()
                    except Exception as exc:
                        self._load_error = f"{type(exc).__name__}: {exc}"[:400]
                        self._load_failed_at = time.monotonic()
                        raise
                    self._load_error = None
                model = self._model
        self._last_used = time.monotonic()
        return model

    @contextlib.contextmanager
    def in_use(self):
        """Mark this provider busy for the length of one generation.

        The idle sweeper skips a busy provider, so a model is never unloaded
        out from under a running job. Before this, idleness was measured from
        load() -- the START of a job -- with no notion of work in flight, so a
        generation outlasting MODEL_IDLE_TIMEOUT could be unloaded mid-run, and
        with MAX_CONCURRENT_JOBS > 1 the next request would then load a second
        multi-GB copy while the first job still held the original.
        """
        with self._load_lock:
            self._active += 1
        try:
            yield self
        finally:
            with self._load_lock:
                self._active -= 1
                # Idle time counts from when the work finished.
                self._last_used = time.monotonic()

    def unload_if_idle(self, timeout: float) -> bool:
        """Unload only if no generation is using the model and it has sat idle
        past `timeout`. The check and the unload happen under the same lock
        that in_use() and load() take, so a job cannot start in between.

        Never waits for that lock. load() holds it for the whole multi-minute
        _load(), and a sweep that waited there stalled behind the load -- on
        the event loop, freezing the API. A held lock means a load or an
        in_use() transition is under way: busy, not idle, so skip this round.
        """
        if not self._load_lock.acquire(blocking=False):
            return False
        try:
            if self._active or self._model is None or not self._last_used:
                return False
            if time.monotonic() - self._last_used <= timeout:
                return False
            self.unload()
            return True
        finally:
            self._load_lock.release()

    def unload(self) -> None:
        if self._model is None:
            return
        self._model = None
        # Collect first: a model caught in a reference cycle is not freed by
        # dropping this reference, and empty_cache can only return blocks that
        # nothing references any more.
        gc.collect()
        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except ImportError:
            pass

    @property
    def loaded(self) -> bool:
        return self._model is not None

    @property
    def idle_seconds(self) -> float:
        if self._model is None or not self._last_used:
            return 0.0
        return time.monotonic() - self._last_used

    # -- generation -----------------------------------------------------------

    @abc.abstractmethod
    def generate(self, req: GenerateRequest) -> AudioResult:
        """Synchronous, blocking generation. Runs on a worker thread."""

    def info(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "capability": self.capability.value,
            "license": self.license,
            "requires_gpu": self.requires_gpu,
            "remote": self.remote,
            "description": self.description,
            "available": self.available(),
            "unavailable_reason": self.unavailable_reason(),
            "loaded": self.loaded,
            "voices": [
                {"id": v.id, "name": v.name, "description": v.description, "cloned": v.cloned}
                for v in self.voices()
            ],
            "params": [
                {
                    "name": p.name,
                    "type": p.type,
                    "default": p.default,
                    "minimum": p.minimum,
                    "maximum": p.maximum,
                    "description": p.description,
                }
                for p in self.params()
            ],
        }
