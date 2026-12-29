"""Show backup status or explicitly create one encrypted archive on separate storage."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import sqlite3
import stat
import sys
import tarfile
import tempfile
import time
import warnings
from getpass import GetPassWarning, getpass
from pathlib import Path
from secrets import token_hex
from typing import BinaryIO

from . import backup_snapshot, catalog, sessions


def _path(name: str) -> Path:
    path = Path(os.environ.get(name, ""))
    if not path.is_absolute() or path == path.parent or path.resolve(strict=True) != path:
        raise ValueError("Expected a direct absolute path")
    return path


def _separate_storage(path: Path, data: Path, destination: Path) -> bool:
    # A missing mount must not silently turn the backup into another local copy.
    return destination.stat().st_dev not in {
        item.stat().st_dev for item in (path, data, data / "audio", data / "voices")
    }


def _destination(path: Path, data: Path) -> tuple[Path, os.stat_result]:
    folder = _path("STORY_BACKUP_DIR")
    info = folder.stat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077
            or not data.is_dir() or path.is_relative_to(data)
            or any(folder.is_relative_to(p) or p.is_relative_to(folder) for p in (data, path.parent))
            or not _separate_storage(path, data, folder)):
        raise ValueError("Expected separate private storage")
    return folder, info


def _sync(folder: Path) -> None:
    fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _save(path: Path, report: dict) -> None:
    # A failed status update must not destroy the previous successful receipt.
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        stage = Path(handle.name)
        try:
            handle.write(json.dumps(report, sort_keys=True).encode())
            handle.flush()
            os.fsync(handle.fileno())
            os.replace(stage, path)
            _sync(path.parent)
        finally:
            stage.unlink(missing_ok=True)


def _validate(item: dict, *, success: bool = False) -> None:
    if item is None:
        return
    if not isinstance(item, dict) or not re.fullmatch("[a-f0-9]{32}", str(item.get("id"))):
        raise ValueError
    fields = {"id", "status", "startedAt", "finishedAt"}
    state = item.get("status")
    if state == "success":
        fields.update(("file", "bytes", "sha256"))
        if "snapshotAt" in item:
            fields.add("snapshotAt")
        if (item.get("file") != f"story-{item['id']}.tar.age" or type(item.get("bytes")) is not int
                or item["bytes"] <= 0 or not re.fullmatch("[a-f0-9]{64}", str(item.get("sha256")))):
            raise ValueError
    elif success or state not in ("running", "failed"):
        raise ValueError
    elif state == "failed":
        fields.add("reason")
        if item.get("reason") not in ("storage", "recipient", "snapshot", "publish"):
            raise ValueError
    if (item.keys() != fields or type(item["startedAt"]) is not int
            or (item["finishedAt"] is not None if state == "running" else type(item["finishedAt"]) is not int)):
        raise ValueError
    if "snapshotAt" in item and (type(item["snapshotAt"]) is not int or
                                 not 0 <= item["startedAt"] <= item["snapshotAt"] <= item["finishedAt"]):
        raise ValueError


def _load(path: Path) -> dict:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {"lastAttempt": None, "lastSuccess": None}
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 4096:
            raise ValueError
        report = json.load(handle)
    if not isinstance(report, dict) or report.keys() != {"lastAttempt", "lastSuccess"}:
        raise ValueError
    _validate(report["lastAttempt"])
    _validate(report["lastSuccess"], success=True)
    return report


def _pack(stage: Path, output: BinaryIO) -> int:
    # Read back the staged inventory before emitting any bytes. Never include
    # the surrounding directory, which can also hold operational credentials.
    manifest = stage / "manifest.json"
    if not stat.S_ISREG(manifest.lstat().st_mode):
        raise ValueError
    raw = manifest.read_bytes()
    metadata = json.loads(raw)
    cutoff = metadata["snapshotAt"]
    if type(cutoff) is not int or cutoff < 0:
        raise ValueError("Invalid backup cutoff")
    files = metadata["files"]
    expected = ["catalog.sqlite3"]
    for folder in (stage / "audio", stage / "voices"):
        if folder.is_symlink():
            raise ValueError
        if folder.is_dir():
            expected.extend(p.relative_to(stage).as_posix() for p in folder.iterdir())
    if [e["path"] for e in files] != sorted(expected):
        raise ValueError("Incomplete inventory")
    with tarfile.open(fileobj=output, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for entry in [*files, {"path": manifest.name}]:
            name = entry["path"]
            if name not in ("catalog.sqlite3", "manifest.json") and not backup_snapshot._MEDIA.fullmatch(name):
                raise ValueError
            path = stage / name
            item = tarfile.TarInfo(name)
            item.mode = 0o600
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise ValueError
                item.size = info.st_size
                archive.addfile(item, source)
    output.seek(0)
    with tarfile.open(fileobj=output, mode="r:") as packed:
        for entry in files:
            member = packed.next()
            if member is None or member.name != entry["path"] or member.size != entry["bytes"]:
                raise ValueError
            with packed.extractfile(member) as stream:
                if _digest(stream) != entry["sha256"]:
                    raise ValueError
        member = packed.next()
        if member is None or member.name != "manifest.json" or member.size != len(raw):
            raise ValueError
        with packed.extractfile(member) as stream:
            if stream.read() != raw or packed.next() is not None:
                raise ValueError
    output.seek(0)
    return cutoff


def _digest(stream: BinaryIO) -> str:
    digest = hashlib.sha256()
    while chunk := stream.read(1024 * 1024):
        digest.update(chunk)
    return digest.hexdigest()


class _EncryptedOutput:
    """Compare what the encryptor sent with what the destination stored."""

    def __init__(self, stream: BinaryIO):
        self.stream = stream
        self.digest = hashlib.sha256()

    def write(self, block: bytes) -> int:
        n = self.stream.write(block)
        if n != len(block):
            raise OSError("Incomplete backup")
        self.digest.update(block)
        return n

    def flush(self) -> None:
        self.stream.flush()

    def fileno(self) -> int:
        return self.stream.fileno()


def _publish(source: BinaryIO, folder: Path, device: int, identifier: str, recipient) -> dict:
    import pyrage

    name = f"story-{identifier}.tar.age"
    partial = name + ".partial"
    # Keep writes anchored to the checked mount, even if it disconnects.
    info = os.fstat(device)
    if not os.path.samestat(info, folder.lstat()):
        raise OSError("Storage changed")
    fd = os.open(partial, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=device)
    try:
        with os.fdopen(fd, "w+b") as output:
            sink = _EncryptedOutput(output)
            pyrage.encrypt_io(source, sink, [recipient])
            if source.tell() != os.fstat(source.fileno()).st_size:
                raise OSError("Incomplete encryption")
            output.flush()
            os.fsync(fd)
            size = output.tell()
            output.seek(0)
            digest = _digest(output)
            if (not size or output.tell() != size or digest != sink.digest.hexdigest()
                    or not os.path.samestat(info, folder.lstat())
                    or not os.path.samestat(os.fstat(fd), os.stat(partial, dir_fd=device, follow_symlinks=False))):
                raise OSError("Incomplete backup")
        # The final name appears only after full sync and readback. A
        # collision must never replace an earlier copy.
        os.link(partial, name, src_dir_fd=device, dst_dir_fd=device)
    finally:
        os.unlink(partial, dir_fd=device)
    os.fsync(device)
    return {"file": name, "bytes": size, "sha256": digest}


def _capture(snapshot, path: Path, data: Path, stage: Path) -> int:
    # Exclude WAL commits between pinning the read and sampling the clock.
    with catalog.connect(path) as reservation:
        # SQLite can silently open read-only and accept BEGIN IMMEDIATE
        # without reserving the writer. Require write access without changing a row.
        reservation.execute("UPDATE accounts SET name=name WHERE 0")
        with snapshot() as (db, cutoff):
            # Release before copying. Committing even an empty transaction
            # can wait for our own rollback-journal reader.
            reservation.rollback()
            backup_snapshot.capture(db, data, stage, cutoff=cutoff)
    return cutoff


def _create(snapshot, path: Path, status: Path, report: dict) -> None:
    attempt = {"status": "running", "id": token_hex(16), "startedAt": time.time_ns() // 1_000_000,
               "finishedAt": None}
    report["lastAttempt"] = attempt
    _save(status, report)
    reason = "storage"
    try:
        data = _path("DATA_DIR")
        folder, expected = _destination(path, data)
        device = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            if not os.path.samestat(expected, os.fstat(device)):
                raise OSError("Storage changed")
            reason = "recipient"
            import pyrage

            recipient = pyrage.x25519.Recipient.from_str(os.environ.get("STORY_BACKUP_RECIPIENT", ""))
            reason = "snapshot"
            with tempfile.TemporaryFile(dir=path.parent) as packed:
                with tempfile.TemporaryDirectory(dir=path.parent, prefix=".story-stage-") as temp:
                    cutoff = _capture(snapshot, path, data, Path(temp))
                    # Changes can commit while media is copying. The receipt
                    # must describe the same cutoff as the encrypted manifest.
                    if _pack(Path(temp), packed) != cutoff or not 0 <= attempt["startedAt"] <= cutoff:
                        raise ValueError("Backup cutoff changed")
                reason = "publish"
                result = _publish(packed, folder, device, attempt["id"], recipient)
        finally:
            os.close(device)
    except Exception:
        # Library errors can include a recipient, a prompt or a private path.
        # Keep the failed step and the previous good result, never that text.
        attempt.update(status="failed", reason=reason)
        finished = time.time_ns() // 1_000_000
    else:
        # Never replace the last good receipt with an impossible interval
        # after a backwards clock adjustment during publication.
        finished = time.time_ns() // 1_000_000
        if finished < cutoff:
            attempt.update(status="failed", reason="publish")
        else:
            attempt.update(status="success", snapshotAt=cutoff, **result)
            report["lastSuccess"] = attempt
    attempt["finishedAt"] = finished
    _save(status, report)


def run(login: str, password: str, *, create: bool = False) -> dict:
    path = _path("STORY_CATALOG")
    if not path.is_file() or path.stat().st_nlink != 1 or type(create) is not bool:
        raise ValueError
    status = path.with_name(path.name + ".backup.json")
    lock = path.with_name(path.name + ".backup.lock")
    snapshot = sessions.administrator(path, login, password)
    with snapshot():
        if not create and not lock.exists():
            report = _load(status)
            if report["lastAttempt"] is None:
                return report
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "r+b"):
        if not stat.S_ISREG(os.fstat(fd).st_mode) or os.fstat(fd).st_nlink != 1:
            raise ValueError
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if create:
                raise
            return _load(status)
        report = _load(status)
        if create:
            _create(snapshot, path, status, report)
        elif (last := report["lastAttempt"]) and last["status"] == "running":
            # The lock was released before a final receipt was recorded.
            last["status"] = "interrupted"
        return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, allow_abbrev=False,
        epilog="Times are UTC milliseconds since the Unix epoch. New backups record snapshotAt while "
               "holding the SQLite writer reservation. Changes before finishedAt can still be missing. "
               "Older receipts can show null or a time before an included write. "
               "Reconcile from the verified archive contents.",
    )
    parser.add_argument("login")
    parser.add_argument("--create", action="store_true", help="Start one backup now (requires a writable catalog)")
    args = parser.parse_args(argv)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", GetPassWarning)
            password = getpass("Administrator password: ")
        report = run(args.login, password, create=args.create)
    except (EOFError, GetPassWarning, OSError, ValueError, sqlite3.Error, catalog.CatalogError):
        print("Backup unavailable. Check administrator access and configuration.", file=sys.stderr)
        return 1
    # Reading a legacy receipt must not rewrite it or invent a cutoff.
    for item in report.values():
        if item and item["status"] == "success":
            item.setdefault("snapshotAt", None)
    print(json.dumps(report, sort_keys=True))
    return int(args.create and report["lastAttempt"]["status"] != "success")


if __name__ == "__main__":
    os.umask(0o077)
    raise SystemExit(main())
