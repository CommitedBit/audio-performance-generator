"""Use a separate, offline catalog to constrain an older isolated recovery."""
from __future__ import annotations

import os
import secrets
import sqlite3
import stat
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

from . import catalog, legacy_inventory, restore_checks, sessions


def _pin(path: Path) -> tuple[int, ...]:
    # A surviving file is a stopped, standalone database. Even read-only
    # SQLite opens can create WAL sidecars or include another file's changes.
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise ValueError("Expected a direct evidence path")
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("Expected a standalone catalog")
    if any(os.path.lexists(str(path) + suffix) for suffix in ("-wal", "-shm", "-journal")):
        raise ValueError("Unsettled catalog")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        if not os.path.samestat(info, os.fstat(fd)) or os.read(fd, 20)[18:] != b"\x01\x01":
            raise ValueError("Expected a standalone catalog")
    finally:
        os.close(fd)
    return legacy_inventory._fingerprint(info)


def _integrity(later: sqlite3.Connection, held: Path, size: int) -> None:
    if catalog._state(later) != (20, 20):
        raise catalog.CatalogError("Expected version 20 evidence")
    pages = later.execute("PRAGMA page_count").fetchone()[0]
    if pages * later.execute("PRAGMA page_size").fetchone()[0] != size:
        raise ValueError("Invalid evidence length")
    # As in restore_checks, a read-only handle can skip CHECK constraints.
    # Check this exact authorized snapshot on a query-only disposable copy.
    with TemporaryDirectory(dir=held.parent) as folder:
        check = Path(folder) / "check.db"
        check.touch(mode=0o600, exist_ok=False)
        with closing(sqlite3.connect(check)) as copy:
            later.backup(copy)
            copy.execute("PRAGMA query_only=ON")
            copy.execute("PRAGMA trusted_schema=OFF")
            if (copy.execute("PRAGMA integrity_check").fetchone()[0] != "ok"
                    or copy.execute("PRAGMA foreign_key_check").fetchone()):
                raise catalog.CatalogError("Invalid surviving catalog")
            restore_checks._accounts(copy)


def _lineage(db: sqlite3.Connection, later: sqlite3.Connection, login: str) -> None:
    administrator = ("SELECT a.id FROM accounts a JOIN credentials c ON a.id=c.account_id "
                     "WHERE a.kind='full' AND c.admin=1 AND c.login=?")
    original = db.execute(administrator, (login,)).fetchone()
    current = later.execute(administrator, (login,)).fetchone()
    if not original or not current or original[0] != current[0]:
        raise PermissionError("Different recovery authority")

    # Guest enrollment can become a full account. Credentials can rotate
    # without changing either the underlying account or the login mapping.
    accounts = ("SELECT a.id, a.kind, c.login, c.admin FROM accounts a "
                "LEFT JOIN credentials c ON a.id=c.account_id")
    for key, kind, prior, admin in db.execute(accounts):
        row = later.execute(accounts + " WHERE a.id=?", (key,)).fetchone()
        if (not row or (kind == "full" and row[1] != "full")
                or (prior is not None and row[2] != prior) or (admin and not row[3])):
            raise ValueError("Inconsistent account lineage")

    # Purges permanently reserve the project ID and its private take IDs.
    if later.execute("SELECT 1 FROM deleted_projects d JOIN projects p ON p.id=d.project_id LIMIT 1").fetchone():
        raise ValueError("Conflicting deletion evidence")
    for project, at in db.execute("SELECT project_id, deleted_at FROM deleted_projects"):
        if not later.execute("SELECT 1 FROM deleted_projects WHERE project_id=? AND deleted_at=?",
                             (project, at)).fetchone():
            raise ValueError("Missing deletion evidence")
    if later.execute("SELECT 1 FROM retired_takes r JOIN media m ON r.media_id=m.id "
                     "LEFT JOIN private_takes t ON t.media_id=m.id "
                     "WHERE m.kind!='audio' OR t.media_id IS NOT NULL LIMIT 1").fetchone():
        raise ValueError("Conflicting retired take")
    retired = "SELECT m.id, m.owner_id, m.source_id FROM retired_takes r JOIN media m ON r.media_id=m.id"
    for row in db.execute(retired):
        if not later.execute(retired + " WHERE m.id=? AND m.owner_id=? AND m.source_id=?", tuple(row)).fetchone():
            raise ValueError("Missing retired take")


@contextmanager
def surviving(
    db: sqlite3.Connection, path: Path, login: str, password: str,
) -> Iterator[sqlite3.Connection]:
    """Yield only the authenticated read transaction. Commit the derived copy after exit."""
    if not db.in_transaction or catalog._state(db) != (20, 20):
        raise catalog.CatalogError("Expected a recovery transaction")
    held = Path(db.execute("PRAGMA database_list").fetchone()[2])
    initial = _pin(path)
    if not held.is_file() or held.samefile(path):
        raise ValueError("Expected separate evidence")
    try:
        reader = sessions.administrator(path, login, password)
    except TypeError:
        # A damaged salt or verifier can have SQLite's TEXT storage class.
        raise PermissionError("Invalid recovery authority") from None
    with reader() as (later, _):
        _integrity(later, held, path.stat().st_size)
        _lineage(db, later, login)
        if _pin(path) != initial:
            raise ValueError("Changed recovery evidence")
        yield later
    if _pin(path) != initial:
        raise ValueError("Changed recovery evidence")


def block_clients(db: sqlite3.Connection) -> int:
    """Invalidate old clients in the disposable derivative, preserving ownership and attribution."""
    if not db.in_transaction or catalog._state(db) != (20, 20):
        raise catalog.CatalogError("Expected a recovery transaction")
    for table in ("media_relays", "mix_previews", "sessions", "invitations", "devices"):
        db.execute(f"DELETE FROM {table}")
    # Retain the v20 enrollment shape, but give each row fresh, independent
    # random bytes unrelated to a password. No replacement password is issued.
    accounts = db.execute("SELECT account_id FROM credentials").fetchall()
    db.executemany("UPDATE credentials SET salt=?, verifier=? WHERE account_id=?",
                   ((secrets.token_bytes(16), secrets.token_bytes(32), key) for key, in accounts))
    return len(accounts)
