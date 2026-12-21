"""On-disk storage for generated audio and voice-clone reference samples."""
from __future__ import annotations

import json
import os
import re
import tempfile
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

from . import legacy_inventory
from .config import get_settings

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _safe(audio_id: str) -> str:
    """Reject anything that could escape the data directory.

    Ids come from URL path params, so this is the trust boundary.
    """
    if not _ID_RE.match(audio_id):
        raise ValueError(f"invalid id: {audio_id!r}")
    return audio_id


def save_audio(data: bytes, *, suffix: str = ".wav", meta: dict | None = None) -> str:
    s = get_settings()
    audio_id = uuid.uuid4().hex
    (s.audio_dir / f"{audio_id}{suffix}").write_bytes(data)
    record = {"id": audio_id, "suffix": suffix, "bytes": len(data), "created_at": time.time(), **(meta or {})}
    (s.audio_dir / f"{audio_id}.json").write_text(json.dumps(record, indent=2))
    return audio_id


def audio_path(audio_id: str) -> Path | None:
    s = get_settings()
    audio_id = _safe(audio_id)
    for p in s.audio_dir.glob(f"{audio_id}.*"):
        if p.suffix != ".json":
            return p
    return None


def audio_meta(audio_id: str) -> dict | None:
    s = get_settings()
    p = s.audio_dir / f"{_safe(audio_id)}.json"
    if not p.exists():
        return None
    return json.loads(p.read_text())


def delete_audio(audio_id: str) -> bool:
    audio_id = _safe(audio_id)
    # This legacy unlink has no account identity or transaction. Keep it
    # unavailable even on a partially configured gateway or worker.
    if "STORY_CATALOG" in os.environ or "STORY_ORIGIN" in os.environ:
        return False
    s = get_settings()
    found = False
    for p in s.audio_dir.glob(f"{audio_id}.*"):
        p.unlink(missing_ok=True)
        found = True
    return found


# -- voice clone references ---------------------------------------------------

def save_voice_reference(data: bytes, name: str, *, suffix: str = ".wav") -> dict:
    s = get_settings()
    voice_id = uuid.uuid4().hex
    (s.voices_dir / f"{voice_id}{suffix}").write_bytes(data)
    record = {
        "id": voice_id,
        "name": name or f"Voice {voice_id[:6]}",
        "suffix": suffix,
        "bytes": len(data),
        "created_at": time.time(),
    }
    (s.voices_dir / f"{voice_id}.json").write_text(json.dumps(record, indent=2))
    return record


_reference: ContextVar[tuple[str, Path] | None] = ContextVar("voice_reference", default=None)


def voice_reference_digest(voice_id: str) -> str:
    return legacy_inventory.read_voice(get_settings().voices_dir, voice_id).sha256


@contextmanager
def verified_voice_reference(voice_id: str, expected: str) -> Iterator[None]:
    # Chatterbox opens a pathname, potentially more than once. Give this job
    # the exact bytes we checked even if the upload is replaced while decoding.
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "reference"
        with path.open("xb") as stream:
            item = legacy_inventory.read_voice(get_settings().voices_dir, voice_id, stream)
        if item.sha256 != expected:
            raise ValueError("changed voice")
        token = _reference.set((voice_id, path.rename(path.with_suffix(item.suffix))))
        try:
            yield
        finally:
            _reference.reset(token)


def voice_reference_path(voice_id: str) -> Path | None:
    _safe(voice_id)
    if bound := _reference.get():
        return bound[1] if bound[0] == voice_id else None
    directory = get_settings().voices_dir
    try:
        item = legacy_inventory.read_voice(directory, voice_id)
    except ValueError:
        return None
    return directory / (voice_id + item.suffix)


def list_voice_references() -> list[dict]:
    s = get_settings()
    out = []
    for p in sorted(s.voices_dir.glob("*.json")):
        try:
            # Discovery builds the provider list before filtering out clones.
            # A bad sidecar must not disable everyone's built-in voices.
            if p.is_symlink() or not p.is_file() or not _ID_RE.fullmatch(p.stem) or p.stem == "default":
                continue
            record = json.loads(p.read_text(encoding="utf-8"))
            if not isinstance(record, dict) or record.get("id") != p.stem:
                continue
            name = record.get("name", p.stem)
            if not isinstance(name, str):
                continue
            name.encode("utf-8")
            out.append(record)
        except (OSError, ValueError, RecursionError):
            continue
    return out


def delete_voice_reference(voice_id: str) -> bool:
    s = get_settings()
    voice_id = _safe(voice_id)
    found = False
    for p in s.voices_dir.glob(f"{voice_id}.*"):
        p.unlink(missing_ok=True)
        found = True
    return found


def usage() -> dict:
    s = get_settings()
    def total(d: Path) -> tuple[int, int]:
        files = [p for p in d.glob("*") if p.suffix != ".json"]
        return len(files), sum(p.stat().st_size for p in files)
    n_audio, b_audio = total(s.audio_dir)
    n_voice, b_voice = total(s.voices_dir)
    return {
        "audio_files": n_audio,
        "audio_bytes": b_audio,
        "voice_files": n_voice,
        "voice_bytes": b_voice,
        "data_dir": str(s.data_dir),
    }
