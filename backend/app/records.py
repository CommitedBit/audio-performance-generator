"""Catalog writes share the caller's transaction, including during a retried import."""
from __future__ import annotations

import re
import sqlite3
import time
from typing import Literal
from uuid import uuid4

from . import catalog


def _check_account_id(value: str) -> None:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{32}", value):
        raise ValueError("invalid account id")


def _check_name(value: str) -> None:
    if not isinstance(value, str) or not value.strip():
        raise ValueError("a name or title is required")


def create_account(db: sqlite3.Connection, name: str, *, kind: Literal["full", "guest"] = "full") -> str:
    _check_name(name)
    if kind not in ("full", "guest"):
        raise ValueError("invalid account kind")
    account_id = uuid4().hex
    db.execute("INSERT INTO accounts (id, name, kind) VALUES (?, ?, ?)", (account_id, name, kind))
    return account_id


def create_device(db: sqlite3.Connection, account_id: str) -> str:
    _check_account_id(account_id)
    device_id = uuid4().hex
    db.execute("INSERT INTO devices (id, account_id) VALUES (?, ?)", (device_id, account_id))
    return device_id


def valid_project_id(value: str) -> bool:
    # Unlike account and media IDs, these also come from versioned documents.
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", value) is not None


def touch_project(db: sqlite3.Connection, project_id: str) -> None:
    # Earlier APIs can still change a title-only project during rollback.
    # Keep its parked timestamp accurate without requiring v10 to be installed.
    table = "project_activity"
    if db.execute("PRAGMA user_version").fetchone()[0] < 10:
        table = "_saved_v10_project_activity"
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name=?", (table,)).fetchone():
            return
    db.execute(
        f"INSERT INTO {table} (project_id, updated_at) VALUES (?, ?) "
        "ON CONFLICT (project_id) DO UPDATE SET updated_at=excluded.updated_at",
        (project_id, int(time.time() * 1000)),
    )


def deleted(db: sqlite3.Connection, project_id: str) -> bool:
    # A stale client could otherwise recreate a deleted story after rollback.
    table = catalog.installed_table(db, 20, "deleted_projects")
    return table is not None and db.execute(
        f"SELECT 1 FROM {table} WHERE project_id=?", (project_id,),
    ).fetchone() is not None


def create_project(db: sqlite3.Connection, owner_id: str, title: str, *, project_id: str | None = None) -> str:
    _check_account_id(owner_id)
    _check_name(title)
    # A guest can edit a shared story but cannot start a separate one.
    if project_id is None:
        project_id = uuid4().hex
    elif not valid_project_id(project_id):
        raise ValueError("invalid project id")
    if deleted(db, project_id):
        raise sqlite3.IntegrityError("Project ID unavailable")
    result = db.execute(
        "INSERT INTO projects (id, owner_id, title) "
        "SELECT ?, id, ? FROM accounts WHERE id = ? AND kind = 'full'",
        (project_id, title, owner_id),
    )
    if result.rowcount != 1:
        raise PermissionError("a full account is required to create a project")
    touch_project(db, project_id)
    return project_id


def register_media(
    db: sqlite3.Connection, owner_id: str, kind: Literal["audio", "voice"], source_id: str
) -> str:
    _check_account_id(owner_id)
    if kind not in ("audio", "voice"):
        raise ValueError("invalid media kind")
    if not isinstance(source_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", source_id):
        raise ValueError("invalid media source id")

    # The same filename can exist in both legacy directories. Concurrent imports
    # must agree on one identity per directory without replacing the first owner.
    db.execute(
        "INSERT INTO media (id, owner_id, kind, source_id) VALUES (?, ?, ?, ?) "
        "ON CONFLICT (kind, source_id) DO NOTHING",
        (uuid4().hex, owner_id, kind, source_id),
    )
    media_id, owner = db.execute(
        "SELECT id, owner_id FROM media WHERE kind = ? AND source_id = ?", (kind, source_id)
    ).fetchone()
    if owner != owner_id:
        raise PermissionError("media already belongs to another account")
    return media_id
