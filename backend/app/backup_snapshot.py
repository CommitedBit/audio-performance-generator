"""Build a private, single-cutoff staging tree for the administrator's backup."""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import stat
import time
from contextlib import closing
from pathlib import Path

from . import catalog

_CATALOG = "catalog.sqlite3"
_MEDIA = re.compile(
    r"audio/[A-Za-z0-9_-]{1,64}\.(?:wav|mp3|json)"
    r"|voices/[A-Za-z0-9_-]{1,64}\.(?:wav|mp3|flac|ogg|m4a|json)"
)


def _prepare(copy: sqlite3.Connection, cutoff: int) -> None:
    # The archive must stand alone without a WAL or live worker leases.
    copy.execute("PRAGMA journal_mode=DELETE")
    copy.execute("PRAGMA foreign_keys=ON")
    if copy.execute("PRAGMA foreign_key_check").fetchone():
        raise catalog.CatalogError("Inconsistent backup references")
    with copy:
        for table in ("media_relays", "mix_previews", "sessions", "invitations"):
            copy.execute(f"DELETE FROM {table}")
        unfinished = "status IN ('queued','running')"
        copy.execute(f"INSERT INTO generation_interruptions SELECT id FROM generation_jobs WHERE {unfinished}")
        copy.execute(f"UPDATE generation_jobs SET status='error', finished_at=? WHERE {unfinished}", (cutoff / 1000,))
    # Rebuild the copy to exclude old pages containing expired authority
    # and data deleted from the live catalog before this snapshot.
    copy.execute("VACUUM")
    if copy.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
        raise catalog.CatalogError("Invalid backup catalog")


def _describe(path: Path, name: str) -> dict:
    digest = hashlib.sha256()
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size <= 0:
            raise ValueError("Invalid backup file")
        while block := stream.read(1024 * 1024):
            digest.update(block)
        if stream.tell() != info.st_size:
            raise ValueError("Incomplete backup file")
    return {"path": name, "bytes": info.st_size, "sha256": digest.hexdigest()}


def _inventory(target: Path) -> list[dict]:
    files = [_describe(target / _CATALOG, _CATALOG)]
    for folder in target.iterdir():
        if folder.name == _CATALOG:
            continue
        if folder.name not in ("audio", "voices") or not stat.S_ISDIR(folder.lstat().st_mode):
            raise ValueError("Unexpected backup entry")
        for path in folder.iterdir():
            name = path.relative_to(target).as_posix()
            if not _MEDIA.fullmatch(name):
                raise ValueError("Unexpected backup file")
            files.append(_describe(path, name))
    return sorted(files, key=lambda item: item["path"])


def capture(db: sqlite3.Connection, data: Path, target: Path, *, cutoff: int | None = None) -> None:
    """Consume the caller's authenticated read transaction. The caller owns staging cleanup."""
    from . import backup_media

    # The administrator can supply the instant just before opening this
    # reader. A later WAL commit may already exist when copying starts.
    if cutoff is None:
        cutoff = time.time_ns() // 1_000_000
    if type(cutoff) is not int or cutoff < 0:
        raise ValueError("Invalid backup cutoff")
    if not db.in_transaction or db.execute("PRAGMA user_version").fetchone()[0] != 20:
        raise catalog.CatalogError("Expected an active version 20 catalog snapshot")
    if not stat.S_ISDIR(target.lstat().st_mode) or any(target.iterdir()):
        raise ValueError("Expected an empty backup directory")
    path = target / _CATALOG
    path.touch(mode=0o600, exist_ok=False)
    with closing(sqlite3.connect(path)) as copy:
        try:
            db.backup(copy)
        finally:
            # Do not block project edits during validation, vacuum or media I/O.
            db.rollback()
        _prepare(copy, cutoff)
    with catalog.connect(path, read_only=True) as snapshot:
        backup_media.collect(snapshot, data, target)
    manifest = {"format": 1, "snapshotAt": cutoff, "files": _inventory(target)}
    with os.fdopen(os.open(target / "manifest.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w",
                   encoding="utf-8") as output:
        json.dump(manifest, output, separators=(",", ":"))
