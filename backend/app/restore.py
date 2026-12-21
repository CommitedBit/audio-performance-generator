"""Restore an age backup to a new private directory, isolated from ordinary services."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import stat
import sys
import tempfile
import warnings
from collections.abc import Iterator
from contextlib import closing, contextmanager
from getpass import GetPassWarning, getpass
from pathlib import Path
from typing import BinaryIO

from . import backup, catalog, legacy_inventory, restore_archive, restore_checks

# The gateway, workers and older installers all reject a different application ID.
# No restored authority goes live before reconciliation with later changes.
_HELD = 0x53545231
_DB = Path("private/catalog.sqlite3")
_DIGEST = re.compile("[0-9a-f]{64}")
_ERROR = "Recovery failed. Check the archive, receipt, identity and destination."


class RestoreError(Exception):
    """Do not expose private paths, identities or archive contents in diagnostics."""


def _private(folder: Path) -> os.stat_result:
    info = folder.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != 0o700):
        raise ValueError
    return info


def _location(target: Path) -> os.stat_result:
    if (not target.is_absolute() or target == target.parent or target.name in (".", "..")
            or target.parent.resolve(strict=True) != target.parent):
        raise ValueError
    for key in ("STORY_CATALOG", "DATA_DIR"):
        if value := os.environ.get(key):
            root = Path(value).resolve()
            if key == "STORY_CATALOG":
                root = root.parent
            if target.is_relative_to(root) or root.is_relative_to(target):
                raise ValueError
    return _private(target.parent)


def _copy(path: Path, output: BinaryIO) -> str:
    # Pin one descriptor through the copy. Reopening an archive after
    # checking a receipt could decrypt a different set of bytes.
    info = legacy_inventory._inspect(path, None)
    digest = hashlib.sha256()
    with legacy_inventory._open(path, file=info) as fd:
        while chunk := os.read(fd, 1024 * 1024):
            if output.write(chunk) != len(chunk):
                raise OSError
            digest.update(chunk)
    if output.tell() != info.st_size:
        raise OSError
    return digest.hexdigest()


def _unpack(archive: Path, sha256: str, identity: str, stage: Path) -> dict:
    import pyrage

    if (not archive.is_absolute() or archive.resolve(strict=True) != archive
            or not isinstance(sha256, str) or not _DIGEST.fullmatch(sha256)):
        raise ValueError
    with tempfile.TemporaryFile(dir=stage.parent) as plain:
        with tempfile.TemporaryFile(dir=stage.parent) as encrypted:
            if _copy(archive, encrypted) != sha256:
                raise ValueError
            encrypted.seek(0)
            key = pyrage.x25519.Identity.from_str(identity)
            pyrage.decrypt_io(encrypted, plain, [key])
        plain.seek(0)
        return restore_archive.unpack(plain, stage)


def _mark(path: Path, expected: int, replacement: int) -> str:
    # Only change the staged catalog or an expendable review copy.
    with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True)) as db:
        if db.execute("PRAGMA application_id").fetchone()[0] != expected:
            raise ValueError
        db.execute(f"PRAGMA application_id={replacement}")
        if db.execute("PRAGMA application_id").fetchone()[0] != replacement:
            raise ValueError
    with path.open("rb") as stream:
        return backup._digest(stream)


def _checksum(receipt: dict) -> str:
    # Detect local receipt damage, including the original catalog digest that
    # changes when we restore the normal application ID in a review copy.
    raw = json.dumps(receipt, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(raw).hexdigest()


def _install(stage: Path, target: Path, owner: os.stat_result, receipt: dict) -> None:
    receipt["receiptSha256"] = _checksum(receipt)
    with (stage / "recovery.json").open("xb") as handle:
        os.fchmod(handle.fileno(), 0o600)
        handle.write(json.dumps(receipt, separators=(",", ":")).encode())
    for path in stage.rglob("*"):
        if path.is_file():
            with path.open("rb") as stream:
                os.fsync(stream.fileno())
    for name in ("data/audio", "data/voices", "data", "private"):
        backup._sync(stage / name)
    if not os.path.samestat(owner, _private(target.parent)):
        raise ValueError
    # mkdir is the exclusive claim. A competing restore or an existing
    # empty directory must win over this attempt, never be replaced.
    target.mkdir(mode=0o700)
    folder = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in ("private", "data"):
            os.rename(stage / name, name, dst_dir_fd=folder)
        os.fsync(folder)
        # An interrupted installation without this final marker is never reviewable.
        os.rename(stage / "recovery.json", "recovery.json", dst_dir_fd=folder)
        os.fsync(folder)
        if not os.path.samestat(os.fstat(folder), _private(target)):
            raise ValueError
    finally:
        os.close(folder)
    backup._sync(target.parent)


def run(archive: Path, target: Path, sha256: str, identity: str) -> dict:
    """Use a separately retained digest. The recovery identity is supplied in memory."""
    try:
        owner = _location(target)
        if os.path.lexists(target):
            raise ValueError
        with tempfile.TemporaryDirectory(prefix=".story-restore-", dir=target.parent) as temp:
            stage = Path(temp)
            manifest = _unpack(archive, sha256, identity, stage)
            restore_checks.verify(stage, manifest)
            held = _mark(stage / _DB, catalog._APPLICATION_ID, _HELD)
            report = {"status": "isolated", "snapshotAt": manifest["snapshotAt"],
                      "sha256": sha256, "files": len(manifest["files"])}
            _install(stage, target, owner, {**report, "manifest": manifest, "heldSha256": held})
            return report
    except Exception:
        raise RestoreError(_ERROR) from None


def _contents(folder: Path, expected: set[str]) -> None:
    _private(folder)
    if {entry.name for entry in folder.iterdir()} != expected:
        raise ValueError


def _check_receipt(receipt: dict) -> None:
    fields = {"status", "sha256", "files", "snapshotAt", "manifest", "heldSha256"}
    if (type(receipt["files"]) is not int or type(receipt["snapshotAt"]) is not int
            or not _DIGEST.fullmatch(receipt["sha256"])):
        raise ValueError
    if receipt["status"] == "restricted":
        fields.update(("lossAt", "gapMs", "evidenceAt", "uncheckedMs", "reviewRequired", "blockedLogins", "removed"))
        start, end, later = receipt["snapshotAt"], receipt["lossAt"], receipt["evidenceAt"]
        counts = receipt["removed"]
        if (receipt["reviewRequired"] is not True
                or any(type(receipt[k]) is not int for k in ("lossAt", "gapMs", "uncheckedMs", "blockedLogins"))
                or receipt["blockedLogins"] < 1 or end < start or receipt["gapMs"] != end - start
                or (later is not None and (type(later) is not int or not start < later <= end))
                or receipt["uncheckedMs"] != end - (start if later is None else later)
                or counts.keys() != {"deletedProjects", "newTombstones", "suspendedProjects", "memberships",
                                     "editorGrants", "voiceGrants", "mixes", "uncertainProjects"}
                or any(type(value) is not int or value < 0 for value in counts.values())):
            raise ValueError
    elif receipt["status"] != "isolated":
        raise ValueError
    if receipt.keys() != fields:
        raise ValueError


def _check_restrictions(path: Path, report: dict) -> None:
    # A restricted receipt describes a specific derived catalog. Check the
    # surviving counts even if an operator copied a report from another run.
    removed = report["removed"]
    with catalog.connect(path, read_only=True) as db:
        projects = db.execute("SELECT count(*) FROM projects").fetchone()[0]
        if (db.execute("SELECT 1 FROM devices").fetchone()
                or db.execute("SELECT count(*) FROM credentials").fetchone()[0] != report["blockedLogins"]
                or removed["uncertainProjects"] > projects
                or removed["deletedProjects"] > removed["newTombstones"]
                or removed["newTombstones"] > db.execute("SELECT count(*) FROM deleted_projects").fetchone()[0]):
            raise ValueError
        if report["evidenceAt"] is None and (
            removed["uncertainProjects"] != projects or removed["newTombstones"] or removed["suspendedProjects"]
            or db.execute("SELECT 1 FROM memberships UNION ALL SELECT 1 FROM approved_mixes LIMIT 1").fetchone()
        ):
            raise ValueError


def _review_copy(target: Path, stage: Path) -> dict:
    _contents(target, {"private", "data", "recovery.json"})
    _contents(target / "private", {"catalog.sqlite3"})
    _contents(target / "data", {"audio", "voices"})
    marker = target / "recovery.json"
    info = legacy_inventory._inspect(marker, None)
    with legacy_inventory._open(marker, file=info) as fd, os.fdopen(fd, "rb", closefd=False) as stream:
        receipt = json.load(stream, object_pairs_hook=legacy_inventory._unique)
    if receipt.pop("receiptSha256") != _checksum(receipt):
        raise ValueError
    _check_receipt(receipt)
    manifest = receipt["manifest"]
    files = manifest["files"]
    if receipt["snapshotAt"] != manifest["snapshotAt"] or receipt["files"] != len(files):
        raise ValueError
    for name in ("private", "data", "data/audio", "data/voices"):
        (stage / name).mkdir(mode=0o700)
    for folder in ("audio", "voices"):
        _contents(target / "data" / folder, {
            Path(entry["path"]).name for entry in files if entry["path"].startswith(folder + "/")
        })
    for entry in files:
        if not _DIGEST.fullmatch(entry["sha256"]):
            raise ValueError
        name = entry["path"]
        if name == "catalog.sqlite3":
            path = _DB
        elif re.fullmatch(r"(audio|voices)/[A-Za-z0-9_-]{1,64}\.[a-z0-9]+", name):
            path = Path("data") / name
        else:
            raise ValueError
        with (stage / path).open("xb") as copy:
            os.fchmod(copy.fileno(), 0o600)
            digest = _copy(target / path, copy)
        if digest != (receipt["heldSha256"] if path == _DB else entry["sha256"]):
            raise ValueError

    # SQLite changes the header and change counter on both ID transitions.
    # Check the held file before reopening it, then bind the inventory to
    # the normalized copy for a second full logical and media verification.
    active = _mark(stage / _DB, _HELD, catalog._APPLICATION_ID)
    record = next(item for item in files if item["path"] == "catalog.sqlite3")
    record["sha256"] = active
    restore_checks.verify(stage, manifest)
    if receipt["status"] == "restricted":
        _check_restrictions(stage / _DB, receipt)
    return receipt


@contextmanager
def review(target: Path) -> Iterator[tuple[Path, Path]]:
    """For local, disconnected rehearsal only. Discard all review edits on exit."""
    try:
        _location(target)
        temp = tempfile.TemporaryDirectory(prefix=".story-review-", dir=target.parent)
    except Exception:
        raise RestoreError(_ERROR) from None
    with temp as folder:
        stage = Path(folder)
        try:
            _review_copy(target, stage)
        except Exception:
            raise RestoreError(_ERROR) from None
        yield stage / _DB, stage / "data"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("archive", type=Path)
    parser.add_argument("target", type=Path, help="New directory inside a private recovery directory")
    parser.add_argument("--sha256", required=True, help="Digest from the separately saved backup receipt")
    args = parser.parse_args(argv)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", GetPassWarning)
            identity = getpass("Recovery identity: ")
        report = run(args.archive, args.target, args.sha256, identity)
    except (EOFError, GetPassWarning, OSError, RestoreError):
        print(_ERROR, file=sys.stderr)
        return 1
    print(json.dumps(report, sort_keys=True))
    return 0


if __name__ == "__main__":
    os.umask(0o077)
    raise SystemExit(main())
