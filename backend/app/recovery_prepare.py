"""Prepare a separate private installation after an independently witnessed final stop.

The record fingerprint is only a commitment to bytes and operator declarations.
It cannot prove those declarations or establish custody. See docs/recovery-preparation.md.
"""

from __future__ import annotations

import argparse
import hmac
import json
import os
import sqlite3
import sys
import tempfile
import warnings
from collections.abc import Callable
from getpass import GetPassWarning, getpass
from pathlib import Path

from . import (
    backup,
    backup_snapshot,
    catalog,
    legacy_inventory,
    reconcile,
    recovery_evidence,
    recovery_removals,
    restore,
    restore_checks,
    sessions,
    versions,
)

_ERROR = "Preparation refused. Keep all copies offline and inspect the evidence and destination."
_EMPTY = (
    "memberships",
    "editor_grants",
    "voice_grants",
    "approved_mixes",
    "sessions",
    "invitations",
    "devices",
    "media_relays",
    "mix_previews",
)


class PrepareError(Exception):
    """Keep operator input and private filesystem details out of diagnostics."""


def _check_times(later: sqlite3.Connection, stop: int) -> None:
    # Write timestamps can disprove an owner's boundary. Expiry deadlines
    # for invitations and sessions are deliberately in the future.
    for table, field, kind, bound in (
        ("deleted_projects", "deleted_at", "integer", stop // 1000),
        ("project_activity", "updated_at", "integer", stop),
        ("story_versions", "superseded_at", "integer", stop // 1000),
        ("generation_jobs", "created_at", "real", stop / 1000),
        ("generation_jobs", "started_at", "real", stop / 1000),
        ("generation_jobs", "finished_at", "real", stop / 1000),
    ):
        if later.execute(
            f"SELECT 1 FROM {table} WHERE {field} IS NOT NULL AND "
            f"(typeof({field})!=? OR {field}<0 OR {field}>?) LIMIT 1",
            (kind, bound),
        ).fetchone():
            raise ValueError


def _enrollment(
    db: sqlite3.Connection, later: sqlite3.Connection, name: str
) -> tuple[sqlite3.Row, sqlite3.Row]:
    # A login added or promoted since the backup cannot be re-enrolled.
    # Check the same fields at the witnessed stop and during rotation.
    prior, final = sessions._lookup(db, name), sessions._lookup(later, name)
    if not prior or not final or any(prior[k] != final[k] for k in ("id", "login", "kind", "admin")):
        raise PermissionError
    return prior, final


def _commitment(
    db: sqlite3.Connection,
    later: sqlite3.Connection,
    digest: str,
    sha256: str,
    snapshot_at: int,
    as_of: int,
    loss_at: int,
    login: str,
    participants: list[str],
    voices_verified: bool,
) -> str:
    if (
        any(type(value) is not int for value in (snapshot_at, as_of, loss_at))
        or not 0 <= snapshot_at < as_of == loss_at <= reconcile._now()
        or not restore._DIGEST.fullmatch(sha256)
        or type(voices_verified) is not bool
        or catalog._state(later) != (20, 20)
    ):
        raise ValueError
    _check_times(later, as_of)
    names = [sessions.normalize_login(name) for name in (login, *participants)]
    if len(set(names)) != len(names):
        raise ValueError
    ids = [_enrollment(db, later, name)[0]["id"] for name in names]
    # v20 has no installation UUID. Bind the exact final bytes, the original archive,
    # and stable account IDs in addition to checking lineage in surviving().
    return restore._checksum(
        {
            "purpose": "private-recovery-v1",
            "finalSha256": digest,
            "archiveSha256": sha256,
            "snapshotAt": snapshot_at,
            "evidenceAt": as_of,
            "lossAt": loss_at,
            "administrator": ids[0],
            "participants": ids[1:],
            "voicesVerified": voices_verified,
        }
    )


def _destination(archive: Path, target: Path, evidence: Path) -> os.stat_result:
    owner = restore._location(target)
    if (
        os.path.lexists(target)
        or target.is_relative_to(archive.parent)
        or target.is_relative_to(evidence.parent)
        or any(
            os.path.lexists(folder / marker)
            for folder in target.parents
            for marker in ("recovery.json", "preparation.json")
        )
    ):
        raise ValueError
    return owner


def _verify_archive(archive: Path, sha256: str, identity: str, snapshot_at: int, work: Path) -> None:
    manifest = restore._unpack(archive, sha256, identity, work)
    restore_checks.verify(work, manifest)
    if snapshot_at != manifest["snapshotAt"]:
        raise ValueError


def record(
    *,
    archive: Path,
    target: Path,
    identity: str,
    evidence: Path,
    sha256: str,
    snapshot_at: int,
    as_of: int,
    loss_at: int,
    login: str,
    participants: list[str],
    voices_verified: bool,
    password: str,
) -> str:
    """At the witnessed stop only. The owner must retain and authenticate this value independently."""
    try:
        _destination(archive, target, evidence)
        initial = recovery_evidence._pin(evidence)
        with tempfile.TemporaryDirectory(prefix=".story-record-", dir=target.parent) as folder:
            work = Path(folder)
            _verify_archive(archive, sha256, identity, snapshot_at, work)
            with (
                catalog.connect(work / restore._DB, read_only=True) as db,
                recovery_evidence.surviving(db, evidence, login, password) as later,
                evidence.open("rb") as stream,
            ):
                result = _commitment(
                    db,
                    later,
                    backup._digest(stream),
                    sha256,
                    snapshot_at,
                    as_of,
                    loss_at,
                    login,
                    participants,
                    voices_verified,
                )
        if recovery_evidence._pin(evidence) != initial:
            raise ValueError
        return result
    except Exception:
        raise PrepareError(_ERROR) from None


def _matches(row: sqlite3.Row, password: str) -> bool:
    _, secret = sessions._validate(row["login"], password)
    return hmac.compare_digest(sessions._derive(secret, row["salt"]), row["verifier"])


def _replacement(
    db: sqlite3.Connection, later: sqlite3.Connection, login: str, current: str, read: Callable[[str], str]
) -> tuple[bytes, bytes, str]:
    name = sessions.normalize_login(login)
    prior, final = _enrollment(db, later, name)
    if not _matches(final, current):
        raise PermissionError
    password = read(f"New password for {name}: ")
    if password != read("Repeat new password: ") or _matches(prior, password) or _matches(final, password):
        raise PermissionError
    _, salt, verifier = sessions._credentials(name, password)
    return salt, verifier, prior["id"]


def _check_private(db: sqlite3.Connection) -> None:
    if any(db.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone() for table in _EMPTY):
        raise ValueError


def _subtract(db: sqlite3.Connection, later: sqlite3.Connection, voices_verified: bool) -> None:
    removed = recovery_removals.apply(db, later)
    if removed["uncertainProjects"]:
        raise ValueError
    # A deleted project has already been purged. Surviving heads must
    # advance monotonically, including when a user restores an older version.
    for project, revision, body in db.execute("SELECT project_id,revision,body FROM story_documents"):
        head = versions._check_head(later, project)
        if head is None or head < revision:
            raise ValueError
        table = "story_documents" if head == revision else "story_versions"
        prior = later.execute(
            f"SELECT body FROM {table} WHERE project_id=? AND revision=?", (project, revision)
        ).fetchone()
        if prior is None:
            # Automatic history may expire, but its high-water mark survives.
            if not later.execute(
                "SELECT 1 FROM retired_versions WHERE project_id=? AND revision>=?", (project, revision)
            ).fetchone():
                raise ValueError
        elif prior[0] != body:
            raise ValueError
    # IDs alone cannot establish continued consent or ongoing ownership. An
    # authorized operator must also verify consent for the exact archived samples.
    query = (
        "SELECT m.id,m.kind,m.owner_id,m.source_id,r.media_id IS NOT NULL FROM media m "
        "LEFT JOIN retired_takes r ON r.media_id=m.id"
    )
    for row in db.execute(query):
        if (row[1] == "voice" and not voices_verified) or row != later.execute(
            query + " WHERE m.id=?", (row[0],)
        ).fetchone():
            raise ValueError
    # No grant is carried forward, even if both snapshots agree on it.
    recovery_removals.apply(db, None)


def _publish(path: Path, folder: int) -> None:
    # Atomic exclusive creation. No reader should see a partial copy, including
    # readers which never look for a receipt. Staging shares the same filesystem.
    os.link(path, path.name, dst_dir_fd=folder, follow_symlinks=False)
    path.unlink()
    os.fsync(folder)


def _install(stage: Path, target: Path, owner: os.stat_result, report: dict, inventory: dict) -> None:
    receipt = json.dumps(report, sort_keys=True).encode()
    with (stage / "preparation.json").open("xb") as stream:
        os.fchmod(stream.fileno(), 0o600)
        stream.write(receipt)
    for path in stage.rglob("*"):
        if path.is_file():
            with path.open("rb") as stream:
                os.fsync(stream.fileno())
    for name in ("data/audio", "data/voices", "data", "private"):
        backup._sync(stage / name)
    if not os.path.samestat(owner, restore._private(target.parent)):
        raise ValueError
    target.mkdir(mode=0o700)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    folder = os.open(target, flags)
    try:
        os.mkdir("private", mode=0o700, dir_fd=folder)
        for name in ("data", "preparation.json"):
            os.rename(stage / name, name, dst_dir_fd=folder)
        os.fsync(folder)
        backup._sync(target.parent)
        private = os.open("private", flags, dir_fd=folder)
        try:
            if (
                not os.path.samestat(owner, restore._private(target.parent))
                or not os.path.samestat(os.fstat(folder), restore._private(target))
                or not os.path.samestat(os.fstat(private), restore._private(target / "private"))
            ):
                raise ValueError
            # Re-read the synced bytes, including moved media. A successful
            # rebuild does not cover damage between staging and installation.
            info = legacy_inventory._inspect("preparation.json", folder)
            with legacy_inventory._open("preparation.json", folder, file=info) as fd:
                if os.read(fd, len(receipt) + 1) != receipt:
                    raise ValueError
            restore_checks._directory(target / "data", {"audio", "voices"})
            files = [backup_snapshot._describe(stage / restore._DB, restore._DB.name)]
            for area in ("audio", "voices"):
                for item in restore_checks._directory(target / "data" / area):
                    files.append(backup_snapshot._describe(item, f"{area}/{item.name}"))
            if sorted(files, key=lambda item: item["path"]) != inventory["files"]:
                raise ValueError
            _publish(stage / restore._DB, private)
        finally:
            os.close(private)
    finally:
        os.close(folder)


def run(
    archive: Path,
    target: Path,
    *,
    identity: str,
    approval: str,
    read: Callable[[str], str],
    evidence: Path,
    sha256: str,
    snapshot_at: int,
    as_of: int,
    loss_at: int,
    login: str,
    participants: list[str],
    voices_verified: bool,
) -> dict:
    """Create a private derivative only. No existing recovery or service is modified."""
    try:
        owner = _destination(archive, target, evidence)
        if not restore._DIGEST.fullmatch(approval):
            raise ValueError
        initial = recovery_evidence._pin(evidence)
        with tempfile.TemporaryDirectory(prefix=".story-prepare-", dir=target.parent) as folder:
            work, stage, copy = (Path(folder) / name for name in ("work", "stage", "final.db"))
            work.mkdir(mode=0o700)
            stage.mkdir(mode=0o700)
            with copy.open("xb") as stream:
                os.fchmod(stream.fileno(), 0o600)
                digest = restore._copy(evidence, stream)
            _verify_archive(archive, sha256, identity, snapshot_at, work)
            if initial != recovery_evidence._pin(evidence):
                raise ValueError
            password = read("Current administrator password: ")
            with (
                catalog.connect(work / restore._DB) as db,
                recovery_evidence.surviving(db, copy, login, password) as later,
            ):
                # A digest of the source stream alone cannot prove which bytes reached SQLite.
                # surviving() pins this exact copy for the lifetime of the read transaction.
                with copy.open("rb") as stream:
                    if backup._digest(stream) != digest:
                        raise ValueError
                expected = _commitment(
                    db,
                    later,
                    digest,
                    sha256,
                    snapshot_at,
                    as_of,
                    loss_at,
                    login,
                    participants,
                    voices_verified,
                )
                if not hmac.compare_digest(approval, expected):
                    raise PermissionError
                _subtract(db, later, voices_verified)
                updates = [_replacement(db, later, login, password, read)]
                for name in participants:
                    current = read(f"Current password for {name}: ")
                    updates.append(_replacement(db, later, name, current, read))
                blocked = recovery_evidence.block_clients(db)
                db.executemany("UPDATE credentials SET salt=?,verifier=? WHERE account_id=?", updates)
                _check_private(db)
            inventory = reconcile._rebuild(work, stage, snapshot_at)
            with catalog.connect(stage / restore._DB, read_only=True) as db:
                _check_private(db)
            report = {
                "status": "prepared-private",
                "snapshotAt": snapshot_at,
                "lossAt": loss_at,
                "sha256": sha256,
                "inventorySha256": restore._checksum(inventory),
                "enrolled": len(updates),
                "blockedLogins": blocked - len(updates),
            }
            if initial != recovery_evidence._pin(evidence):
                raise ValueError
            _install(stage, target, owner, report, inventory)
            return report
    except Exception:
        raise PrepareError(_ERROR) from None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    actions = parser.add_subparsers(dest="action", required=True)
    stop = actions.add_parser(
        "record", help="Fingerprint a witnessed final stop for independent custody", allow_abbrev=False
    )
    prepare = actions.add_parser(
        "prepare", help="Verify prior approval and prepare a separate private copy", allow_abbrev=False
    )
    for command in (stop, prepare):
        command.add_argument("--archive", type=Path, required=True, help="Original encrypted backup")
        command.add_argument(
            "--target",
            type=Path,
            required=True,
            help="Absent path in a private offline directory. Only prepare creates this path.",
        )
        command.add_argument("--evidence", type=Path, required=True, help="Standalone final v20 catalog")
        command.add_argument(
            "--sha256", required=True, help="Independently verified encrypted archive SHA-256"
        )
        command.add_argument(
            "--snapshot-at", required=True, type=int, help="Archive cutoff in UTC milliseconds"
        )
        command.add_argument(
            "--as-of", required=True, type=int, help="Last verified writer boundary in UTC milliseconds"
        )
        command.add_argument(
            "--loss-at", required=True, type=int, help="Loss boundary in UTC milliseconds, must equal --as-of"
        )
        command.add_argument(
            "--admin", required=True, dest="login", help="Current enrolled administrator login"
        )
        command.add_argument(
            "--participant",
            action="append",
            dest="participants",
            default=[],
            help="Additional login enrolled in both catalogs and present to re-enroll (repeat for each)",
        )
        command.add_argument(
            "--voices-verified",
            action="store_true",
            help="Owner independently confirmed current consent for every archived voice",
        )
    args = vars(parser.parse_args(argv))
    action = args.pop("action")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", GetPassWarning)
            if action == "record":
                identity = getpass("Backup age identity: ")
                result = {
                    "recordSha256": record(
                        **args, identity=identity, password=getpass("Current administrator password: ")
                    )
                }
            else:
                approval = getpass("Independently retained final record SHA-256: ")
                identity = getpass("Backup age identity: ")
                result = run(**args, identity=identity, approval=approval, read=getpass)
    except (EOFError, GetPassWarning, OSError, PrepareError, KeyboardInterrupt):
        print(_ERROR, file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    os.umask(0o077)
    raise SystemExit(main())
