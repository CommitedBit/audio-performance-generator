"""Validate a private, freshly unpacked backup before it can be used for recovery."""
from __future__ import annotations

import shutil
import sqlite3
import stat
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from . import backup_media, backup_snapshot, catalog, records, sessions

_CATALOG = "catalog.sqlite3"


def _directory(path: Path, expected: set[str] | None = None) -> list[Path]:
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise ValueError("Invalid recovery directory")
    entries = list(path.iterdir())
    if expected is not None and {p.name for p in entries} != expected:
        raise ValueError("Unexpected recovery layout")
    return entries


def _layout(stage: Path) -> list[str]:
    _directory(stage, {"private", "data"})
    files = _directory(stage / "private", {_CATALOG})
    _directory(stage / "data", {"audio", "voices"})
    for folder in ("audio", "voices"):
        files.extend(_directory(stage / "data" / folder))
    names = []
    for path in files:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Invalid recovery file")
        names.append(path.relative_to(stage).as_posix().split("/", 1)[1])
    return sorted(names)


def _accounts(db: sqlite3.Connection) -> None:
    for table in ("accounts", "devices", "media"):
        for key, in db.execute(f"SELECT id FROM {table}"):
            records._check_account_id(key)
    for name, in db.execute("SELECT name FROM accounts UNION ALL SELECT title FROM projects"):
        records._check_name(name)
    for project, in db.execute("SELECT id FROM projects UNION ALL SELECT project_id FROM deleted_projects"):
        if not records.valid_project_id(project):
            raise ValueError("Invalid project ID")

    # A legacy owner can exist without a login. At least one full administrator
    # must be enrolled, and every existing login must be usable by the reader.
    administrator = False
    for row in db.execute(
        "SELECT c.login, c.admin, a.kind, typeof(c.salt), length(c.salt), typeof(c.verifier), length(c.verifier) "
        "FROM credentials c JOIN accounts a ON a.id=c.account_id"
    ):
        if sessions.normalize_login(row[0]) != row[0] or tuple(row[3:]) != ("blob", 16, "blob", 32):
            raise ValueError("Invalid enrollment")
        if row[1]:
            if row[2] != "full":
                raise ValueError("Invalid administrator")
            administrator = True
    if not administrator:
        raise ValueError("Missing administrator")


def _scopes(db: sqlite3.Connection) -> None:
    # Membership may have ended after an author saved a draft, generated a
    # private take or approved a mix. Only active grants require an Editor.
    for query in (
        "SELECT 1 FROM projects p JOIN accounts a ON a.id=p.owner_id WHERE a.kind!='full'",
        "SELECT 1 FROM memberships m JOIN projects p ON p.id=m.project_id WHERE p.owner_id=m.account_id",
        "SELECT 1 FROM editor_grants g JOIN memberships m USING(project_id,account_id) "
        "JOIN projects p ON p.id=g.project_id JOIN accounts a ON a.id=g.account_id "
        "WHERE m.role!='editor' OR g.grantor_id!=p.owner_id OR (g.permission='copy' AND a.kind!='full')",
        "SELECT 1 FROM voice_grants g JOIN memberships m USING(project_id,account_id) "
        "JOIN media v ON v.id=g.voice_id WHERE m.role!='editor' OR g.grantor_id!=v.owner_id OR v.kind!='voice'",
        "SELECT 1 FROM projects p JOIN deleted_projects d ON p.id=d.project_id",
        # No transition from implicit Active leads to explicit Active in one step.
        "SELECT 1 FROM project_lifecycle WHERE state='active' AND version=1",
        "SELECT 1 FROM generation_jobs WHERE status IN ('queued','running') OR "
        "(status='done' AND (typeof(sample_rate)!='integer' OR sample_rate<=0))",
        "SELECT 1 FROM generation_interruptions i JOIN generation_jobs j ON j.id=i.job_id WHERE j.status!='error'",
        "SELECT 1 FROM take_placements p LEFT JOIN generation_jobs j USING(media_id) WHERE j.id IS NULL",
        "SELECT 1 FROM past_placements p LEFT JOIN generation_jobs j USING(media_id) WHERE j.id IS NULL",
        # The draft reader joins on the latest receipt. A missing receipt
        # would silently hide private work, and a future one would block saves.
        "SELECT 1 FROM drafts d LEFT JOIN draft_requests r USING(author_id, project_id, kind, id) "
        "GROUP BY d.author_id,d.project_id,d.kind,d.id "
        "HAVING count(r.sequence)!=d.revision OR max(r.revision)!=d.revision",
        "SELECT 1 FROM timeline_edits e LEFT JOIN story_documents d USING(project_id) "
        "WHERE d.project_id IS NULL OR e.revision>d.revision",
    ):
        if db.execute(query + " LIMIT 1").fetchone():
            raise ValueError("Inconsistent recovery record")


def _approvals(db: sqlite3.Connection) -> None:
    # The collector checked each tag and any retained source. An approved WAV
    # can outlast its source only when automatic expiry left a revision marker.
    for project, tag, head, retired in db.execute(
        "SELECT a.project_id, a.version, d.revision, coalesce(r.revision,0) FROM approved_mixes a "
        "LEFT JOIN story_documents d USING(project_id) LEFT JOIN retired_versions r USING(project_id)"
    ):
        revision = int(tag[1:].split("-", 1)[0])
        if head is None or revision > head:
            raise ValueError("Missing approved project")
        if retired < revision < head and not db.execute(
            "SELECT 1 FROM story_versions WHERE project_id=? AND revision=?", (project, revision),
        ).fetchone():
            raise ValueError("Missing approval source")


def _check(db: sqlite3.Connection, size: int) -> None:
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA query_only=ON")
    db.execute("PRAGMA trusted_schema=OFF")
    if catalog._state(db) != (20, 20):
        raise catalog.CatalogError("Expected catalog 20")
    pages = db.execute("PRAGMA page_count").fetchone()[0]
    if pages * db.execute("PRAGMA page_size").fetchone()[0] != size:
        raise ValueError("Invalid catalog length")
    if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
        raise catalog.CatalogError("Damaged recovery catalog")
    for table in ("sessions", "invitations", "media_relays", "mix_previews"):
        if db.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone():
            raise ValueError("Live authorization in backup")
    _accounts(db)
    _scopes(db)


def verify(stage: Path, manifest: dict) -> None:
    """Check a format-one snapshot without starting services or changing the restored files."""
    if (not isinstance(manifest, dict) or manifest.keys() != {"format", "snapshotAt", "files"}
            or type(manifest["format"]) is not int or manifest["format"] != 1
            or type(manifest["snapshotAt"]) is not int or manifest["snapshotAt"] < 0
            or not isinstance(manifest["files"], list)):
        raise ValueError("Invalid recovery inventory")
    files = manifest["files"]
    if (any(not isinstance(f, dict) or type(f.get("bytes")) is not int for f in files)
            or [f.get("path") for f in files] != _layout(stage)):
        raise ValueError("Recovery inventory mismatch")

    # SQLite can skip CHECK constraints during integrity_check on a read-only
    # file handle. Give it a writable copy with query_only enabled. A sidecar
    # or a failed verification must never change the restored catalog.
    with TemporaryDirectory(dir=stage) as tmp:
        output = Path(tmp)
        path = output / _CATALOG
        shutil.copyfile(stage / "private" / _CATALOG, path)
        with path.open("rb") as stream:
            if stream.read(20)[18:] != b"\x01\x01":
                raise ValueError("Expected standalone catalog")
        with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=rw", uri=True)) as db:
            _check(db, path.stat().st_size)
            backup_media.collect(db, stage / "data", output)
            _approvals(db)
        # Backups deliberately skip loose and unlinked retired media. Even
        # a declared extra must fail restoration, never become a loose file.
        if backup_snapshot._inventory(output) != files:
            raise ValueError("Restored contents differ from backup")
