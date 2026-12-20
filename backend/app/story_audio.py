"""Validate story recordings inside the caller's authorized catalog transaction."""
from __future__ import annotations

import io
import math
import os
import sqlite3
import wave

from . import legacy_inventory
from .config import get_settings
from .providers.base import mp3_duration

# Per recording, independent of the number of clips in the story. PCM data
# can be hundreds of MB. Its header and physical length suffice for timing.
_WAV_HEADER = 64 * 1024
_MAX_MP3 = 64 * 1024 * 1024


def _wav_duration(header: bytes, size: int) -> float:
    with io.BytesIO(header) as buf, wave.open(buf, "rb") as wav:
        frames, rate = wav.getnframes(), wav.getframerate()
        # wave reports the declared count even for a truncated file, and
        # rounds down a data chunk that ends halfway through a sample.
        start = buf.tell()
        payload = int.from_bytes(header[start - 4:start], "little")
        if (not frames or not rate or payload != frames * wav.getnchannels() * wav.getsampwidth()
                or start + payload > size or int.from_bytes(header[4:8], "little") + 8 != size):
            raise ValueError
        return frames / rate


def _duration(folder: int, source: str) -> float:
    # Match the two formats served by media_access. A glob would take the
    # first of two conflicting payloads and scan the entire library per clip.
    candidates = []
    for suffix in (".wav", ".mp3"):
        name = source + suffix
        try:
            os.stat(name, dir_fd=folder, follow_symlinks=False)
        except FileNotFoundError:
            continue
        candidates.append(name)
    if len(candidates) != 1:
        raise ValueError
    name = candidates[0]
    info = legacy_inventory._inspect(name, folder)
    with legacy_inventory._open(name, folder, file=info) as fd, os.fdopen(fd, "rb", closefd=False) as stream:
        if name.endswith(".wav"):
            return _wav_duration(stream.read(_WAV_HEADER), info.st_size)
        if info.st_size > _MAX_MP3:
            raise ValueError
        return mp3_duration(stream.read(info.st_size), strict=True)


def resolve(db: sqlite3.Connection, actor_id: str, project_id: str, clips: list[dict]) -> set[str]:
    """Return distinct catalog IDs. Authorize the entire edit before accessing the filesystem."""
    sources = {clip["audioId"] for clip in clips}
    media = set()
    for source in sources:
        row = db.execute(
            "SELECT m.id FROM media m JOIN accounts a ON a.id=m.owner_id "
            "LEFT JOIN private_takes t ON t.media_id=m.id "
            "WHERE m.kind='audio' AND m.source_id=? AND ("
            "EXISTS (SELECT 1 FROM project_audio p WHERE p.media_id=m.id AND p.project_id=?) "
            "OR (m.owner_id=? AND (t.project_id=? OR (t.project_id IS NULL AND a.kind='full'))))",
            (source, project_id, actor_id, project_id),
        ).fetchone()
        if not row:
            raise PermissionError("Recording unavailable")
        media.add(row[0])
    if not media:
        return media
    try:
        folder = os.open(get_settings().audio_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            durations = {source: _duration(folder, source) for source in sources}
        finally:
            os.close(folder)
    except (OSError, EOFError, RuntimeError, ValueError, wave.Error, legacy_inventory._Invalid):
        raise ValueError("Invalid recording") from None
    for clip in clips:
        if not math.isclose(clip["sourceDuration"], durations[clip["audioId"]], rel_tol=0, abs_tol=1e-9):
            raise ValueError("Incorrect recording duration")
    return media


def linked(db: sqlite3.Connection, project_id: str, clips: list[dict]) -> bool:
    """Check every stored link, including unexpected extras, without opening any recordings."""
    rows = db.execute(
        "SELECT m.kind, m.source_id FROM project_audio p LEFT JOIN media m ON m.id=p.media_id "
        "WHERE p.project_id=?", (project_id,),
    )
    return {tuple(row) for row in rows} == {("audio", clip["audioId"]) for clip in clips}
