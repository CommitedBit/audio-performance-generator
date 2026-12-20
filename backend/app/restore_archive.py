"""Read exactly the format-1 archive written by backup._pack into private staging."""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import tarfile
from pathlib import Path
from typing import BinaryIO

from .backup_snapshot import _CATALOG, _MEDIA

_BLOCK = tarfile.BLOCKSIZE
_PREFIX = re.compile(rb'\{"format":1,"snapshotAt":(0|[1-9][0-9]{0,18}),"files":\[')


def _header(plain: BinaryIO) -> tuple[str, int]:
    # General tar readers accept extended names, links, alternate encodings
    # and hidden headers. The writer emits just one fixed block per file.
    raw = plain.read(_BLOCK)
    try:
        member = tarfile.TarInfo.frombuf(raw, "ascii", "strict")
    except tarfile.HeaderError as exc:
        raise ValueError("Invalid backup header") from exc
    expected = tarfile.TarInfo(member.name)
    expected.mode = 0o600
    expected.size = member.size
    if member.size <= 0 or raw != expected.tobuf(tarfile.USTAR_FORMAT):
        raise ValueError("Unexpected backup member")
    return member.name, member.size


def _copy(plain: BinaryIO, path: Path, size: int) -> str:
    digest = hashlib.sha256()
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as output:
        remaining = size
        while remaining:
            block = plain.read(min(remaining, 1024 * 1024))
            if not block:
                raise ValueError("Incomplete backup member")
            output.write(block)
            digest.update(block)
            remaining -= len(block)
    return digest.hexdigest()


def _manifest(plain: BinaryIO, size: int, files: list[dict]) -> dict:
    # The clock is the only field we cannot reconstruct. Compare canonical
    # JSON one row at a time, without allocating the claimed manifest length.
    start = plain.tell()
    prefix = _PREFIX.match(plain.read(min(size, 64)))
    if prefix is None:
        raise ValueError("Invalid backup manifest")
    plain.seek(start + prefix.end())
    for index, row in enumerate(files):
        expected = (b"," if index else b"") + json.dumps(row, separators=(",", ":")).encode()
        if plain.read(len(expected)) != expected:
            raise ValueError("Backup inventory mismatch")
    if plain.read(2) != b"]}" or plain.tell() != start + size:
        raise ValueError("Incomplete backup inventory")
    return {"format": 1, "snapshotAt": int(prefix[1]), "files": files}


def _zeros(plain: BinaryIO, size: int) -> None:
    if plain.read(size) != bytes(size):
        raise ValueError("Invalid backup padding")


def unpack(plain: BinaryIO, stage: Path) -> dict:
    """The caller verifies the receipt and discards this entire staging area on failure."""
    if not stat.S_ISDIR(stage.lstat().st_mode) or any(stage.iterdir()):
        raise ValueError("Expected an empty restore directory")
    private = stage / "private"
    data = stage / "data"
    for directory in (private, data, data / "audio", data / "voices"):
        directory.mkdir(mode=0o700)

    plain.seek(0)
    files: list[dict] = []
    while True:
        name, size = _header(plain)
        if name == "manifest.json":
            break
        if files and name <= files[-1]["path"]:
            raise ValueError("Duplicate or unordered backup member")
        if name == _CATALOG:
            path = private / _CATALOG
        elif _MEDIA.fullmatch(name):
            path = data / name
        else:
            raise ValueError("Unexpected backup path")
        digest = _copy(plain, path, size)
        _zeros(plain, -size % _BLOCK)
        files.append({"path": name, "bytes": size, "sha256": digest})

    if not any(row["path"] == _CATALOG for row in files):
        raise ValueError("Missing backup catalog")
    result = _manifest(plain, size, files)
    _zeros(plain, -size % _BLOCK)
    # Two end blocks, padded to the writer's exact record boundary.
    _zeros(plain, 2 * _BLOCK)
    _zeros(plain, -plain.tell() % tarfile.RECORDSIZE)
    if plain.read(1):
        raise ValueError("Trailing backup data")
    return result
