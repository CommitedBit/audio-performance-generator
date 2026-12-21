"""Preview or register a private offline copy of legacy audio and voices."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
from dataclasses import asdict
from pathlib import Path

from . import catalog, records, sessions
from .legacy_inventory import Issue, Item, scan


class _Blocked(Exception):
    """Leave the transaction before reporting any incomplete import."""


def _path(name: str) -> Path:
    path = Path(os.environ.get(name, ""))
    if not path.is_absolute() or path == path.parent or path.resolve(strict=True) != path:
        raise _Blocked("invalid_path")
    return path


def _digest(data: object) -> str:
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _report(status: str, items: list[Item], issues: list[Issue], *, owner: str | None = None,
            manifest: str | None = None, ids: dict | None = None) -> dict:
    mapping = ids or {}
    return {
        "status": status, "owner_id": owner, "manifest": manifest,
        "counts": {kind: sum(i.kind == kind for i in items) for kind in ("audio", "voice")},
        "items": [{**asdict(i), "media_id": mapping.get((i.kind, i.source_id))} for i in items],
        "issues": [asdict(i) for i in issues],
    }


def _mapping(items: list[Item], ids: dict) -> str:
    return _digest([(i.kind, i.source_id, ids[i.kind, i.source_id]) for i in items])


def _existing(db: sqlite3.Connection, owner: str, manifest: str, items: list[Item]) -> dict:
    # File names alone cannot distinguish a retry from adoption of another
    # library. Only an intact, still-private import can issue the old receipt.
    receipt = db.execute("SELECT owner_id, manifest, mapping FROM legacy_import").fetchone()
    rows = db.execute("SELECT kind, source_id, id, owner_id FROM media").fetchall()
    if not receipt and not rows:
        return {}
    if not receipt or receipt["owner_id"] != owner or receipt["manifest"] != manifest:
        raise _Blocked("different_library")
    ids = {(kind, source): mid for kind, source, mid, account in rows if account == owner}
    if len(rows) != len(items) or set(ids) != {(i.kind, i.source_id) for i in items}:
        raise _Blocked("changed_library")
    if receipt["mapping"] != _mapping(items, ids):
        raise _Blocked("changed_library")
    tables = ["private_takes", "project_audio", "voice_grants"]
    prefix = catalog.history_prefix(db)
    if prefix is not None:
        tables.append(prefix + "version_audio")
    for table in tables:
        if db.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone():
            raise _Blocked("changed_library")
    return ids


def _register(db: sqlite3.Connection, root: Path, login: str, apply: str | None) -> dict:
    if db.execute("PRAGMA user_version").fetchone()[0] < 7:
        raise _Blocked("upgrade_required")
    if db.execute("PRAGMA foreign_key_check").fetchone():
        raise _Blocked("invalid_catalog")
    row = db.execute(
        "SELECT a.id FROM credentials c JOIN accounts a ON a.id=c.account_id "
        "WHERE c.login=? AND a.kind='full'", (sessions.normalize_login(login),),
    ).fetchone()
    if not row:
        raise _Blocked("full_account_required")
    owner = row[0]
    items, issues = scan(root)
    if issues:
        return _report("blocked", items, issues)
    if not items:
        raise _Blocked("empty_library")
    manifest = _digest([owner, [asdict(i) for i in items]])
    if apply is not None and apply != manifest:
        raise _Blocked("preview_mismatch")
    ids = _existing(db, owner, manifest, items)
    status = "unchanged" if ids else "ready"
    if apply is not None and not ids:
        ids = {(i.kind, i.source_id): records.register_media(db, owner, i.kind, i.source_id) for i in items}
        db.execute(
            "INSERT INTO legacy_import (singleton,owner_id,manifest,mapping) VALUES (1,?,?,?)",
            (owner, manifest, _mapping(items, ids)),
        )
        # SQLite cannot lock the filesystem. Check again before commit. Keep
        # all other writers offline until the operator finishes verification.
        if scan(root) != (items, []):
            raise _Blocked("changed_during_import")
        status = "imported"
    return _report(status, items, [], owner=owner, manifest=manifest, ids=ids)


def run(login: str, apply: str | None = None) -> dict:
    try:
        path, root = _path("STORY_CATALOG"), _path("DATA_DIR")
        if not path.is_file() or not root.is_dir() or path.is_relative_to(root):
            raise _Blocked("invalid_path")
        with catalog.connect(path) as db:
            return _register(db, root, login, apply)
    except _Blocked as exc:
        reason = str(exc)
    except (OSError, ValueError, sqlite3.Error, catalog.CatalogError, RuntimeError):
        # Do not expose private paths, metadata or SQLite diagnostics.
        reason = "import_unavailable"
    return _report("blocked", [], [Issue("import", "", reason)])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--owner", required=True, help="Login of the designated full account")
    parser.add_argument("--apply", metavar="MANIFEST", help="Digest from a reviewed preview")
    args = parser.parse_args()
    os.umask(0o077)
    result = run(args.owner, args.apply)
    print(json.dumps(result, sort_keys=True))
    raise SystemExit(int(result["status"] == "blocked"))
