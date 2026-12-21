"""Read an offline legacy copy. Byte integrity does not establish codec validity."""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO, Literal

Kind = Literal["audio", "voice"]
_SUFFIXES = {"audio": {".wav", ".mp3"}, "voice": {".wav", ".mp3", ".flac", ".m4a", ".ogg"}}
_MAX_METADATA = 1024 * 1024


@dataclass(frozen=True, order=True)
class Item:
    kind: Kind
    source_id: str
    suffix: str
    size: int
    sha256: str
    metadata_sha256: str


@dataclass(frozen=True, order=True)
class Issue:
    kind: str
    source_id: str
    reason: str


class _Invalid(Exception):
    def __init__(self, reason: str):
        self.reason = reason


def _fingerprint(info: os.stat_result) -> tuple[int, ...]:
    # Reading may advance atime. Replacement and in-place writes matter.
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _inspect(name: Path | str, parent: int | None, *, directory: bool = False) -> os.stat_result:
    try:
        before = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        raise _Invalid("missing_directory" if directory else "changed") from None
    if stat.S_ISLNK(before.st_mode):
        raise _Invalid("symlink")
    if directory and not stat.S_ISDIR(before.st_mode):
        raise _Invalid("not_directory")
    if not directory and not stat.S_ISREG(before.st_mode):
        raise _Invalid("not_regular")
    if not directory and before.st_nlink != 1:
        raise _Invalid("hardlink")
    return before


@contextmanager
def _open(name: Path | str, parent: int | None = None, *, file: os.stat_result | None = None) -> Iterator[int]:
    """Anchor child lookups to the checked directory even if its pathname is replaced."""
    before = file if file is not None else _inspect(name, parent, directory=True)

    # Refuse a link substituted after stat. A racing FIFO must not block open.
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    if file is None:
        flags |= os.O_DIRECTORY
    fd = os.open(name, flags, dir_fd=parent)
    try:
        expected = _fingerprint(before)
        if _fingerprint(os.fstat(fd)) != expected:
            raise _Invalid("changed")
        yield fd
        after = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if _fingerprint(os.fstat(fd)) != expected or _fingerprint(after) != expected:
            raise _Invalid("changed")
    finally:
        os.close(fd)


def _unique(pairs: list[tuple[str, object]]) -> dict:
    record = dict(pairs)
    if len(pairs) != len(record):
        raise _Invalid("invalid_metadata")
    return record


def _reject_constant(value: str) -> None:
    raise _Invalid("invalid_metadata")


def _metadata(fd: int, kind: Kind, source: str, suffix: str, size: int) -> str:
    # The writers produce small sidecars. Do not allocate memory for a binary
    # mistakenly named .json or let a duplicate key override an earlier ID.
    with os.fdopen(fd, "rb", closefd=False) as stream:
        raw = stream.read(_MAX_METADATA + 1)
    if len(raw) > _MAX_METADATA:
        raise _Invalid("invalid_metadata")
    try:
        record = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique, parse_constant=_reject_constant)
        if not isinstance(record, dict) or record.get("id") != source or record.get("suffix") != suffix:
            raise _Invalid("invalid_metadata")
        if type(record.get("bytes")) is not int or record["bytes"] != size:
            raise _Invalid("invalid_metadata")
        # Voice listings serialize this value back to JSON. One invalid
        # timestamp must not prevent the entire library from being listed.
        if "created_at" in record:
            timestamp = record["created_at"]
            if type(timestamp) not in (int, float) or not math.isfinite(timestamp):
                raise _Invalid("invalid_metadata")
        if kind == "voice":
            name = record.get("name")
            if not isinstance(name, str) or not name.strip():
                raise _Invalid("invalid_metadata")
            name.encode("utf-8")
    except (ValueError, RecursionError, OverflowError):
        raise _Invalid("invalid_metadata") from None
    return hashlib.sha256(raw).hexdigest()


def _item(folder: int, kind: Kind, source: str, suffixes: set[str], snapshot: BinaryIO | None = None) -> Item:
    if kind == "voice" and source == "default":
        # Chatterbox interprets this ID as its built-in voice.
        raise _Invalid("invalid_id")
    # Inspect even orphans so a link cannot masquerade as a missing sidecar.
    files = {ext: _inspect(source + ext, folder) for ext in sorted(suffixes)}
    payloads = suffixes - {".json"}
    if not payloads:
        raise _Invalid("missing_payload")
    if not payloads <= _SUFFIXES[kind]:
        raise _Invalid("unsupported_suffix")
    if len(payloads) != 1:
        raise _Invalid("multiple_payloads")
    if ".json" not in suffixes:
        raise _Invalid("missing_metadata")
    suffix = next(iter(payloads))
    with (
        _open(source + suffix, folder, file=files[suffix]) as payload,
        _open(source + ".json", folder, file=files[".json"]) as sidecar,
    ):
        size = files[suffix].st_size
        if not size:
            raise _Invalid("empty_payload")
        metadata = _metadata(sidecar, kind, source, suffix, size)
        digest = hashlib.sha256()
        remaining = size
        while remaining:
            chunk = os.read(payload, min(remaining, 1024 * 1024))
            if not chunk:
                raise _Invalid("changed")
            digest.update(chunk)
            if snapshot is not None:
                snapshot.write(chunk)
            remaining -= len(chunk)
    return Item(kind, source, suffix, size, digest.hexdigest(), metadata)


def read_voice(directory: Path, source: str, snapshot: BinaryIO | None = None) -> Item:
    """Use the same checks at synthesis as at import. Copy from the hashed descriptor."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", source):
        raise ValueError("invalid voice")
    try:
        with _open(directory) as folder:
            suffixes = {name[len(source):] for name in os.listdir(folder) if name.startswith(source + ".")}
            return _item(folder, "voice", source, suffixes, snapshot)
    except (_Invalid, OSError):
        raise ValueError("unavailable voice") from None


def _issue(kind: str, source: str, exc: Exception) -> Issue:
    # OSError strings may contain private filenames or absolute paths.
    return Issue(kind, source, exc.reason if isinstance(exc, _Invalid) else "unreadable")


def _directory(parent: int, name: str, kind: Kind) -> tuple[list[Item], list[Issue]]:
    items, issues = [], []
    groups: dict[str, set[str]] = {}
    with _open(name, parent) as folder:
        for entry in os.listdir(folder):
            source, _, ext = entry.rpartition(".")
            if not source or not ext:
                issues.append(Issue(kind, "", "unexpected_entry"))
            elif not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", source):
                issues.append(Issue(kind, "", "invalid_id"))
            else:
                groups.setdefault(source, set()).add("." + ext)
        for source, suffixes in sorted(groups.items()):
            try:
                items.append(_item(folder, kind, source, suffixes))
            except (_Invalid, OSError) as exc:
                known = ".json" in suffixes or bool(suffixes & _SUFFIXES[kind])
                issues.append(_issue(kind, source if known else "", exc))
    return items, issues


def scan(root: Path) -> tuple[list[Item], list[Issue]]:
    """Inspect only a dedicated copy of audio/ and voices/. Never initialize storage."""
    items, issues = [], []
    try:
        with _open(root) as parent:
            for entry in os.listdir(parent):
                if entry not in ("audio", "voices"):
                    issues.append(Issue("root", "", "unexpected_entry"))
            for name, kind in (("audio", "audio"), ("voices", "voice")):
                try:
                    found, problems = _directory(parent, name, kind)
                except (_Invalid, OSError) as exc:
                    issues.append(_issue(kind, "", exc))
                else:
                    items.extend(found)
                    issues.extend(problems)
    except (_Invalid, OSError) as exc:
        return [], [_issue("root", "", exc)]
    return sorted(items), sorted(issues)
