"""Reapply known removals to a new, restricted recovery copy without restoring shared access."""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
import warnings
from getpass import GetPassWarning, getpass
from pathlib import Path

from . import backup_snapshot, catalog, recovery_evidence, recovery_removals, restore, restore_checks

_ERROR = "Reconciliation failed. Check the source, evidence, times and destination."


class ReconcileError(Exception):
    """Keep paths, private data and the surviving operator's identity out of diagnostics."""


def _now() -> int:
    return time.time_ns() // 1_000_000


def _rebuild(work: Path, stage: Path, cutoff: int) -> dict:
    # Recollect from the reduced catalog. A purged take can still be needed
    # by another story, but no orphaned private audio should reach the result.
    with catalog.connect(work / restore._DB, read_only=True) as db:
        backup_snapshot.capture(db, work / "data", stage, cutoff=cutoff)
    inventory = stage / "manifest.json"
    manifest = json.loads(inventory.read_bytes())
    inventory.unlink()
    (stage / "private").mkdir(mode=0o700)
    (stage / "catalog.sqlite3").rename(stage / restore._DB)
    (stage / "data").mkdir(mode=0o700)
    for name in ("audio", "voices"):
        (stage / name).mkdir(mode=0o700, exist_ok=True)
        (stage / name).rename(stage / "data" / name)
    restore_checks.verify(stage, manifest)
    return manifest


def _restrict(
    work: Path, evidence: Path | None, as_of: int | None, login: str | None, password: str | None,
) -> tuple[dict, int]:
    with catalog.connect(work / restore._DB) as db:
        if evidence is None:
            if any(value is not None for value in (as_of, login, password)):
                raise ValueError
            removed = recovery_removals.apply(db, None)
        else:
            if as_of is None or login is None or password is None:
                raise ValueError
            with recovery_evidence.surviving(db, evidence, login, password) as later:
                # Permanent deletion records use whole UTC seconds. They can
                # disprove an operator's cutoff, never establish freshness.
                if later.execute("SELECT 1 FROM deleted_projects WHERE deleted_at>? LIMIT 1", (as_of // 1000,)).fetchone():
                    raise ValueError
                removed = recovery_removals.apply(db, later)
        return removed, recovery_evidence.block_clients(db)


def run(
    source: Path, target: Path, sha256: str, loss_at: int, *,
    evidence: Path | None = None, as_of: int | None = None,
    login: str | None = None, password: str | None = None,
) -> dict:
    """The operator supplies the time of loss and the optional evidence cutoff in UTC milliseconds."""
    try:
        restore._location(source)
        owner = restore._location(target)
        if (target.is_relative_to(source) or os.path.lexists(target)
                or type(loss_at) is not int or not 0 <= loss_at <= _now()):
            raise ValueError
        with tempfile.TemporaryDirectory(prefix=".story-reconcile-", dir=target.parent) as folder:
            work = Path(folder)
            original = restore._review_copy(source, work)
            start = original["snapshotAt"]
            if (original["status"] != "isolated" or original["sha256"] != sha256 or loss_at < start
                    or (as_of is not None and (type(as_of) is not int or not start < as_of <= loss_at))):
                raise ValueError
            removed, blocked = _restrict(work, evidence, as_of, login, password)
            with tempfile.TemporaryDirectory(prefix=".story-rebuild-", dir=target.parent) as folder:
                stage = Path(folder)
                manifest = _rebuild(work, stage, start)
                # Evidence can remove access. It cannot advance the data cutoff
                # or certify that nothing was lost after the last usable backup.
                report = {
                    "status": "restricted", "reviewRequired": True, "sha256": sha256,
                    "files": len(manifest["files"]), "snapshotAt": start, "lossAt": loss_at,
                    "evidenceAt": as_of, "gapMs": loss_at - start,
                    "uncheckedMs": loss_at - (start if as_of is None else as_of),
                    "removed": removed, "blockedLogins": blocked,
                }
                restore._check_restrictions(stage / restore._DB, report)
                held = restore._mark(stage / restore._DB, catalog._APPLICATION_ID, restore._HELD)
                receipt = {**report, "manifest": manifest, "heldSha256": held}
                restore._check_receipt(receipt)
                restore._install(stage, target, owner, receipt)
                return report
    except Exception:
        raise ReconcileError(_ERROR) from None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("source", type=Path, help="Original isolated restore")
    parser.add_argument("target", type=Path, help="New directory inside a private recovery directory")
    parser.add_argument("--sha256", required=True, help="Encrypted archive digest from the separate receipt")
    parser.add_argument("--loss-at", type=int, required=True, help="Time of loss in UTC milliseconds")
    evidence = parser.add_mutually_exclusive_group(required=True)
    evidence.add_argument("--evidence", type=Path, help="Later standalone offline catalog from this installation")
    evidence.add_argument("--no-evidence", action="store_true", help="Suspend all sharing on the new copy")
    parser.add_argument("--as-of", type=int, help="Evidence cutoff in UTC milliseconds")
    parser.add_argument("--admin", help="Administrator login on the surviving catalog")
    args = parser.parse_args(argv)
    if (args.evidence is None) != (args.admin is None) or (args.evidence is None) != (args.as_of is None):
        parser.error("Supply --evidence, --admin and --as-of together, or --no-evidence alone")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", GetPassWarning)
            password = getpass("Administrator password: ") if args.evidence is not None else None
        report = run(args.source, args.target, args.sha256, args.loss_at,
                     evidence=args.evidence, as_of=args.as_of, login=args.admin, password=password)
    except (EOFError, GetPassWarning, OSError, ReconcileError):
        print(_ERROR, file=sys.stderr)
        return 1
    print(json.dumps(report, sort_keys=True))
    return 0


if __name__ == "__main__":
    os.umask(0o077)
    raise SystemExit(main())
