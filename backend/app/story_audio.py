"""Check saved recording references and deliver the exact bytes attached to the story."""
from __future__ import annotations

import errno
import hashlib
import io
import math
import os
import sqlite3
import struct
import subprocess
import tempfile
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

from . import catalog, legacy_inventory, pcm, story_format
from .config import get_settings
from .providers.base import AudioResult, SilentOutputError, check_audio_sane, mp3_duration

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


def _check_wav_chunks(data: bytes) -> None:
    # wave stops at the first data chunk and ignores byte rate and block
    # alignment. Other decoders may instead follow those fields or a later
    # data chunk. Require a single, consistent stream before publishing it.
    pos = 12
    seen = set()
    while pos < len(data):
        if len(data) - pos < 8:
            raise ValueError("incomplete WAV chunk header")
        tag, length = struct.unpack_from("<4sI", data, pos)
        pos += 8
        if pos + length > len(data):
            raise ValueError("incomplete WAV chunk")
        if tag in (b"fmt ", b"data"):
            if tag in seen:
                raise ValueError("duplicate WAV chunk")
            seen.add(tag)
        if tag == b"fmt ":
            if length < 16:
                raise ValueError("incomplete WAV format")
            channels, rate, byte_rate, alignment, bits = struct.unpack_from("<HIIHH", data, pos + 2)
            if bits not in (8, 16, 24, 32) or alignment != channels * bits // 8 or byte_rate != rate * alignment:
                raise ValueError("inconsistent PCM format")
        # Some encoders, including Python's wave, omit padding at EOF.
        pos += length + (length & 1)


def generated_duration(result: AudioResult) -> float:
    """Only publish bytes that pass both story timing and signal checks."""
    data = result.audio
    try:
        if result.mime == "audio/wav":
            duration = _wav_duration(data[:_WAV_HEADER], len(data))
            _check_wav_chunks(data)
            check_audio_sane(data)
            return duration
        if result.mime != "audio/mpeg":
            raise SilentOutputError("invalid recording type")
        if len(data) > _MAX_MP3:
            raise SilentOutputError("MP3 recording too large")
        duration = mp3_duration(data, strict=True, check_totals=True)
        # Headers cannot tell silence from speech. Use the same bounded
        # decode as the mix, without ever writing a public audio ID.
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "take.mp3"
            path.write_bytes(data)
            with pcm.decode_mp3(path).open("rb") as stream:
                check_audio_sane(stream, expected_duration=duration)
        return duration
    except (OSError, subprocess.SubprocessError) as exc:
        raise SilentOutputError("could not decode MP3 locally with FFmpeg") from exc
    except (EOFError, ValueError, wave.Error) as exc:
        raise SilentOutputError("incomplete or invalid recording") from exc


@dataclass(frozen=True)
class Attachment:
    source: str
    duration: float
    pin: tuple[str, str] | None

    def verify(self, snapshot: BinaryIO | None = None) -> tuple[str, str]:
        suffix, digest, _ = self.measure(snapshot)
        return suffix, digest

    def measure(self, snapshot: BinaryIO | None = None) -> tuple[str, str, int]:
        """Hash exactly the bytes checked for timing and, for playback, copied for delivery."""
        try:
            folder = os.open(get_settings().audio_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                suffix, duration, digest, size = _read(folder, self.source, snapshot)
            finally:
                os.close(folder)
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                raise ValueError("Invalid recording") from None
            raise
        except (EOFError, RuntimeError, wave.Error, legacy_inventory._Invalid):
            raise ValueError("Invalid recording") from None
        if not math.isclose(self.duration, duration, rel_tol=0, abs_tol=1e-9):
            raise ValueError("Incorrect recording duration")
        if self.pin and self.pin != (suffix, digest):
            raise ValueError("Recording changed")
        return suffix, digest, size


def _read(folder: int, source: str, snapshot: BinaryIO | None) -> tuple[str, float, str, int]:
    candidates = []
    for suffix in (".wav", ".mp3"):
        try:
            os.stat(source + suffix, dir_fd=folder, follow_symlinks=False)
        except FileNotFoundError:
            continue
        candidates.append(suffix)
    if not candidates:
        raise FileNotFoundError
    if len(candidates) != 1:
        raise ValueError("Ambiguous recording")
    suffix = candidates[0]
    name = source + suffix
    info = legacy_inventory._inspect(name, folder)
    digest = hashlib.sha256()
    with legacy_inventory._open(name, folder, file=info) as fd, os.fdopen(fd, "rb", closefd=False) as stream:
        if suffix == ".wav":
            chunk = stream.read(_WAV_HEADER)
            duration = _wav_duration(chunk, info.st_size)
        else:
            if info.st_size > _MAX_MP3:
                raise ValueError("Recording too large")
            chunk = stream.read(info.st_size)
            duration = mp3_duration(chunk, strict=True)
        while chunk:
            digest.update(chunk)
            if snapshot is not None:
                snapshot.write(chunk)
            chunk = stream.read(1024 * 1024)
    return suffix, duration, digest.hexdigest(), info.st_size


def _pin(db: sqlite3.Connection, table: str | None, media: str) -> tuple[str, str] | None:
    if table is None:
        return None
    row = db.execute(f"SELECT suffix, sha256 FROM {table} WHERE media_id=?", (media,)).fetchone()
    return (row[0], row[1]) if row else None


def attachments(db: sqlite3.Connection, project: str, clips: list[dict]) -> dict[str, Attachment]:
    """Read the linked recording pins in the same transaction as open_story."""
    durations = {c["audioId"]: c["sourceDuration"] for c in clips}
    pins = {source: (suffix, digest) for source, suffix, digest in db.execute(
        "SELECT m.source_id, h.suffix, h.sha256 FROM project_audio p "
        "JOIN media m ON m.id=p.media_id JOIN recording_hashes h ON h.media_id=m.id WHERE p.project_id=?",
        (project,),
    )}
    return {source: Attachment(source, duration, pins.get(source)) for source, duration in durations.items()}


def attachment(db: sqlite3.Connection, project: str, source: str, media: str) -> Attachment | None:
    """Called after authorization. Private takes and old bare links have no saved timeline."""
    if not db.execute("SELECT 1 FROM project_audio WHERE project_id=? AND media_id=?", (project, media)).fetchone():
        return None
    table = catalog.installed_table(db, 8, "story_documents")
    if table is None:
        return None
    row = db.execute(f"SELECT body FROM {table} WHERE project_id=?", (project,)).fetchone()
    pin = _pin(db, catalog.installed_table(db, 11, "recording_hashes"), media)
    if row is None and pin is None:
        return None
    if row is not None:
        data = story_format.decode(row[0])["project"]
        for clip in data["clips"]:
            if data["id"] == project and clip["audioId"] == source:
                return Attachment(source, clip["sourceDuration"], pin)
    raise ValueError("Inconsistent recording link")


def personal_audio(db: sqlite3.Connection) -> str:
    """SQL for a personal recording, with media aliased to m in the caller."""
    # A removed project's takes must not become personal library entries.
    # Existing copies authorize them separately via their own project links.
    condition = "NOT EXISTS (SELECT 1 FROM private_takes t WHERE t.media_id=m.id)"
    retired = catalog.installed_table(db, 20, "retired_takes")
    if retired:
        condition += f" AND NOT EXISTS (SELECT 1 FROM {retired} r WHERE r.media_id=m.id)"
    return condition


def resolve(
    db: sqlite3.Connection, actor_id: str, project_id: str, clips: list[dict], *, attach: bool = False,
) -> set[str]:
    """Return distinct catalog IDs. Authorize the entire edit before accessing the filesystem."""
    durations = {clip["audioId"]: clip["sourceDuration"] for clip in clips}
    media = {}
    personal = personal_audio(db)
    for source in durations:
        row = db.execute(
            "SELECT m.id FROM media m JOIN accounts a ON a.id=m.owner_id "
            "WHERE m.kind='audio' AND m.source_id=? AND ("
            "EXISTS (SELECT 1 FROM project_audio p WHERE p.media_id=m.id AND p.project_id=?) "
            "OR (m.owner_id=? AND (EXISTS (SELECT 1 FROM private_takes t WHERE t.media_id=m.id AND t.project_id=?) "
            f"OR (a.kind='full' AND {personal}))))",
            (source, project_id, actor_id, project_id),
        ).fetchone()
        if not row:
            raise PermissionError("Recording unavailable")
        media[source] = row[0]
    for clip in clips:
        if clip["sourceDuration"] != durations[clip["audioId"]]:
            raise ValueError("Inconsistent recording duration")
    hashes = catalog.installed_table(db, 11, "recording_hashes")
    for source, mid in media.items():
        pin = _pin(db, hashes, mid)
        try:
            suffix, digest = Attachment(source, durations[source], pin).verify()
        except OSError:
            raise ValueError("Invalid recording") from None
        if attach and hashes == "recording_hashes" and pin is None:
            db.execute("INSERT INTO recording_hashes VALUES (?,?,?)", (mid, suffix, digest))
    return set(media.values())


def linked(db: sqlite3.Connection, project_id: str, clips: list[dict]) -> bool:
    """Check every stored link, including unexpected extras, without opening any recordings."""
    rows = db.execute(
        "SELECT m.kind, m.source_id FROM project_audio p LEFT JOIN media m ON m.id=p.media_id "
        "WHERE p.project_id=?", (project_id,),
    )
    return {tuple(row) for row in rows} == {("audio", clip["audioId"]) for clip in clips}
