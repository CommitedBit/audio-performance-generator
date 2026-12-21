"""Explicit, reversible SQLite schema for server projects.

The catalog is a separate file. Migrations never inventory media or choose an
owner. Rolling back hides the new tables from active use without dropping rows.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path

_APPLICATION_ID = 0x53544331  # STC1 identifies this sidecar, independent of schema version.
_TABLES = {
    "accounts": """id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        kind TEXT NOT NULL CHECK (kind IN ('full', 'guest'))""",
    "devices": """id TEXT PRIMARY KEY NOT NULL,
        account_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id)""",
    "projects": """id TEXT PRIMARY KEY NOT NULL,
        owner_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        title TEXT NOT NULL CHECK (length(trim(title)) > 0)""",
    "media": """id TEXT PRIMARY KEY NOT NULL,
        owner_id TEXT NOT NULL REFERENCES "{prefix}accounts"(id),
        kind TEXT NOT NULL CHECK (kind IN ('audio', 'voice')),
        source_id TEXT NOT NULL CHECK (instr(source_id, char(0)) = 0
            AND length(source_id) BETWEEN 1 AND 64
            AND source_id NOT GLOB '*[^A-Za-z0-9_-]*'),
        UNIQUE (kind, source_id)""",
}
_PARKED = "_saved_v1_"
_AUTH = {
    "credentials": """account_id TEXT PRIMARY KEY NOT NULL REFERENCES "{prefix}accounts"(id),
        login TEXT UNIQUE NOT NULL COLLATE NOCASE,
        salt BLOB NOT NULL,
        verifier BLOB NOT NULL,
        admin INTEGER NOT NULL DEFAULT 0 CHECK (admin IN (0, 1))""",
    "sessions": """digest BLOB PRIMARY KEY NOT NULL,
        account_id TEXT NOT NULL REFERENCES "{auth}credentials"(account_id),
        expires_at INTEGER NOT NULL""",
}
_PARKED_AUTH = "_saved_v2_"


class CatalogError(RuntimeError):
    """The selected database cannot safely be opened as a project catalog."""


def _schema(version: int, *, credentials: bool) -> dict[str, str]:
    # Quote names the same way as SQLite's ALTER TABLE RENAME. The schema
    # check also covers constraints, which a column-name check would miss.
    prefix = _PARKED if version == 0 else ""
    tables = {
        prefix + name: f'CREATE TABLE "{prefix}{name}" ({columns.format(prefix=prefix)})'
        for name, columns in _TABLES.items()
    }
    if credentials:
        auth = "" if version == 2 else _PARKED_AUTH
        for name, definition in _AUTH.items():
            columns = definition.format(prefix=prefix, auth=auth)
            tables[auth + name] = f'CREATE TABLE "{auth}{name}" ({columns})'
    return tables


def _version(db: sqlite3.Connection) -> int | None:
    app = db.execute("PRAGMA application_id").fetchone()[0]
    version = db.execute("PRAGMA user_version").fetchone()[0]
    objects = dict(db.execute("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL"))
    if not app and not version and not objects:
        return None
    if app != _APPLICATION_ID or version not in (0, 1, 2):
        raise CatalogError("Unrecognized catalog or unsupported version")
    credentials = version == 2 or _PARKED_AUTH + "credentials" in objects
    if objects != _schema(version, credentials=credentials):
        raise CatalogError("Catalog schema mismatch")
    return version


def _rename(db: sqlite3.Connection, tables: dict[str, str], old: str, new: str) -> None:
    for name in tables:
        db.execute(f'ALTER TABLE "{old}{name}" RENAME TO "{new}{name}"')


def migrate(path: Path, target: int = 2) -> None:
    """Install or park core records (v1) and sign-in tables (v2)."""
    if type(target) is not int or target not in (0, 1, 2):
        raise ValueError("Unsupported catalog version")
    if target == 0 and not Path(path).exists():
        return
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys = ON")
        # DDL does not start a transaction implicitly. Take the write lock
        # before checking the version so two installers cannot race.
        db.execute("BEGIN IMMEDIATE")
        current = _version(db)
        if db.execute("PRAGMA foreign_key_check").fetchone():
            raise CatalogError("Catalog contains an unknown owner")
        if current == target or (current is None and target == 0):
            return
        if current is None:
            db.execute(f"PRAGMA application_id = {_APPLICATION_ID}")
            for statement in _schema(1, credentials=False).values():
                db.execute(statement)
        if current == 2:
            # Downgrading must never make old cookies valid after a later upgrade.
            db.execute("DELETE FROM sessions")
            _rename(db, _AUTH, "", _PARKED_AUTH)
        if current == 0:
            _rename(db, _TABLES, _PARKED, "")
        if target == 0:
            _rename(db, _TABLES, "", _PARKED)
        if target == 2:
            parked = db.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (_PARKED_AUTH + "credentials",))
            if parked.fetchone():
                _rename(db, _AUTH, _PARKED_AUTH, "")
            else:
                schema = _schema(2, credentials=True)
                for name in _AUTH:
                    db.execute(schema[name])
        db.execute(f"PRAGMA user_version = {target}")
        if _version(db) != target or db.execute("PRAGMA foreign_key_check").fetchone():
            raise CatalogError("Incomplete catalog migration")


@contextmanager
def connect(path: Path) -> Iterator[sqlite3.Connection]:
    """Open only an active catalog. Commit together or roll back on error."""
    uri = Path(path).resolve().as_uri() + "?mode=rw"
    with closing(sqlite3.connect(uri, uri=True)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        # Reserve the writer before reading the schema. Two deferred readers
        # cannot both upgrade their locks when the same import is retried.
        db.execute("BEGIN IMMEDIATE")
        if _version(db) not in (1, 2):
            raise CatalogError("Project catalog is inactive")
        yield db
