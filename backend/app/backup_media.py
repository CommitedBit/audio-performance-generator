"""Collect the files required by a frozen catalog. Never import loose media."""
from __future__ import annotations

import hashlib
import math
import os
import re
import sqlite3
import struct
import wave
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import BinaryIO

from . import legacy_inventory, mix_approvals, story_audio, story_documents, versions

_CHUNK = 1024 * 1024


def _chunks(db: sqlite3.Connection, row: int, size: int) -> Iterator[bytes]:
    if hasattr(db, "blobopen"):
        with db.blobopen("approved_mixes", "wav", row, readonly=True) as wav:
            while block := wav.read(_CHUNK):
                yield block
    else:
        # Python 3.10 has no incremental BLOB interface.
        for offset in range(0, size, _CHUNK):
            yield db.execute("SELECT substr(wav,?,?) FROM approved_mixes WHERE rowid=?",
                             (offset + 1, _CHUNK, row)).fetchone()[0]


def _approved(db: sqlite3.Connection) -> None:
    # An approval outlives its automatic history entry. Verify its independent
    # WAV in the database rather than re-rendering it from today's recordings.
    for row, project, tag, size, digest in db.execute(
        "SELECT rowid, project_id, version, length(wav), sha256 FROM approved_mixes"
    ):
        mix_approvals.published(db, project)
        revision = int(tag[1:].split("-", 1)[0])
        if revision >= 2**53:
            raise ValueError("Invalid mix version")
        saved = db.execute("SELECT body FROM story_documents WHERE project_id=? AND revision=? UNION ALL "
                           "SELECT body FROM story_versions WHERE project_id=? AND revision=?",
                           (project, revision, project, revision)).fetchone()
        if saved and story_documents._etag(saved[0], revision) != tag:
            raise ValueError("Inconsistent approval")
        header = struct.pack("<4sI8sIHHIIHH4sI", b"RIFF", size - 8, b"WAVEfmt ", 16, 1, 2, 44100,
                             176400, 4, 16, b"data", size - 44)
        actual = hashlib.sha256()
        for i, chunk in enumerate(_chunks(db, row, size)):
            if i == 0 and not chunk.startswith(header):
                raise ValueError("Invalid approval")
            actual.update(chunk)
        if actual.hexdigest() != digest:
            raise ValueError("Changed approval")


def _references(db: sqlite3.Connection) -> dict[str, tuple[float, float]]:
    # Store just the duration range per source, not each document or clip.
    # Keep the same one-nanosecond playback tolerance for every reference.
    lengths: dict[str, tuple[float, float]] = {}

    def remember(source: str, length: float) -> None:
        low, high = lengths.get(source, (length, length))
        lengths[source] = min(low, length), max(high, length)

    for project, in db.execute("SELECT id FROM projects"):
        if versions._check_head(db, project) is None:
            continue
        for rev, in db.execute("SELECT revision FROM story_documents WHERE project_id=? UNION ALL "
                               "SELECT revision FROM story_versions WHERE project_id=?", (project, project)):
            # Epoch zero keeps even superseded snapshots awaiting pruning.
            # The history reader checks canonical documents, names and exact links.
            _, _, sources = versions._snapshot_at(db, project, rev, 0)
            for source, attachment in sources.items():
                remember(source, attachment.duration)
    return lengths


@contextmanager
def _directory(name: str | Path, parent: int | None = None) -> Iterator[int]:
    # New jobs can add unrelated files throughout a backup. Check directory
    # identity instead of invalidating a consistent copy on every mtime change.
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        yield fd
        if not os.path.samestat(os.fstat(fd), os.stat(name, dir_fd=parent, follow_symlinks=False)):
            raise ValueError("Media directory changed")
    finally:
        os.close(fd)


def _create(folder: int, name: str) -> BinaryIO:
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=folder)
    return os.fdopen(fd, "wb")


def _groups(folder: int, rows: dict[str, sqlite3.Row]) -> dict[str, set[str]]:
    # Account for every candidate of each eligible ID, even partial files.
    groups: dict[str, set[str]] = {key: set() for key in rows}
    with os.scandir(folder) as entries:
        for entry in entries:
            source, dot, ext = entry.name.partition(".")
            if source in groups:
                groups[source].add(dot + ext)
                if len(groups[source]) > 2:
                    raise ValueError("Ambiguous media")
    return groups


def _copy(folder: int, output: int, kind: legacy_inventory.Kind, source: str, suffixes: set[str]) -> legacy_inventory.Item:
    payloads = suffixes - {".json"}
    if len(payloads) != 1 or not payloads <= legacy_inventory._SUFFIXES[kind]:
        raise ValueError("Invalid media source")
    with _create(output, source + next(iter(payloads))) as stream:
        item = legacy_inventory._item(folder, kind, source, suffixes, stream)
    # Copy only the exact sidecar validated against that payload.
    name = source + ".json"
    info = legacy_inventory._inspect(name, folder)
    with (legacy_inventory._open(name, folder, file=info) as fd,
          os.fdopen(fd, "rb", closefd=False) as sidecar):
        raw = sidecar.read(legacy_inventory._MAX_METADATA + 1)
    if hashlib.sha256(raw).hexdigest() != item.metadata_sha256:
        raise ValueError("Changed metadata")
    with _create(output, name) as out:
        out.write(raw)
    return item


def _media(db: sqlite3.Connection, kind: legacy_inventory.Kind, lengths: dict[str, tuple[float, float]]) -> dict:
    rows = {}
    for row in db.execute(
        "SELECT m.source_id, h.suffix, h.sha256, r.media_id AS retired, t.project_id AS private, "
        "j.audio_id, j.duration, j.mime, j.project_id AS project, j.account_id, m.owner_id "
        "FROM media m LEFT JOIN recording_hashes h ON h.media_id=m.id "
        "LEFT JOIN retired_takes r ON r.media_id=m.id LEFT JOIN private_takes t ON t.media_id=m.id "
        "LEFT JOIN generation_jobs j ON j.media_id=m.id WHERE m.kind=?", (kind,),
    ):
        source = row["source_id"]
        if not isinstance(source, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", source):
            raise ValueError("Invalid media ID")
        if kind != "audio" and any(row[key] is not None for key in ("retired", "private", "audio_id", "suffix")):
            raise ValueError("Invalid recording kind")
        if row["audio_id"] is not None and (row["audio_id"] != source or row["account_id"] != row["owner_id"]
                                            or row["project"] != row["private"]):
            raise ValueError("Invalid completed take")
        if row["retired"] is not None:
            if row["private"] is not None:
                raise ValueError("Invalid retired take")
            # Retired audio stays only where an independent copy still uses it.
            if source not in lengths:
                continue
        rows[source] = row
    return rows


def _verify(output: int, item: legacy_inventory.Item, row: sqlite3.Row, expected: tuple[float, ...]) -> None:
    if row["suffix"] and (item.suffix, item.sha256) != (row["suffix"], row["sha256"]):
        raise ValueError("Recording changed")
    if row["duration"] is not None:
        mime = "audio/wav" if item.suffix == ".wav" else "audio/mpeg"
        if row["mime"] != mime or type(row["duration"]) not in (int, float):
            raise ValueError("Invalid take format")
        expected += (row["duration"],)
    if expected:
        # Verify playback against the staged recording, never a second lookup
        # on the live volume. Legacy unpinned attachments stay unpinned.
        suffix, duration, digest, _ = story_audio._read(output, item.source_id, None)
        if (suffix, digest) != (item.suffix, item.sha256):
            raise ValueError("Staged recording changed")
        if any(not math.isclose(duration, d, rel_tol=0, abs_tol=1e-9) for d in expected):
            raise ValueError("Invalid recording duration")


def collect(db: sqlite3.Connection, data: Path, target: Path) -> None:
    """Stage a frozen v20 inventory. The caller discards the whole stage on failure."""
    if db.execute("PRAGMA foreign_key_check").fetchone() or db.execute(
        "SELECT 1 FROM voice_grants g JOIN media m ON m.id=g.voice_id WHERE m.kind!='voice' LIMIT 1"
    ).fetchone():
        raise ValueError("Invalid catalog references")
    _approved(db)
    lengths = _references(db)
    try:
        with _directory(data) as root, _directory(target) as stage:
            for kind, area in (("audio", "audio"), ("voice", "voices")):
                rows = _media(db, kind, lengths)
                if not rows:
                    continue
                os.mkdir(area, 0o700, dir_fd=stage)
                with _directory(area, root) as folder, _directory(area, stage) as output:
                    groups = _groups(folder, rows)
                    for source, row in rows.items():
                        item = _copy(folder, output, kind, source, groups[source])
                        if kind == "audio":
                            _verify(output, item, row, lengths.get(source, ()))
                    if groups != _groups(folder, rows):
                        raise ValueError("Changed source inventory")
    except (legacy_inventory._Invalid, EOFError, RuntimeError, wave.Error):
        raise ValueError("Invalid backup media") from None
