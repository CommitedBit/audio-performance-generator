"""Owner-only transitions within the caller's project transaction."""
from __future__ import annotations

import re
import sqlite3

from . import catalog, records

_TRANSITIONS = {
    "archive": {"active": "archived"},
    "unarchive": {"archived": "active"},
    "trash": {"active": "trash", "archived": "trash"},
    "restore": {"trash": "active"},
}
_MAX_VERSION = 2**53 - 1


class Conflict(RuntimeError):
    """An earlier action changed the project or this transition no longer applies."""


def table(db: sqlite3.Connection) -> str | None:
    # Parking the schema must not reopen a trashed project.
    return catalog.installed_table(db, 19, "project_lifecycle")


def state(db: sqlite3.Connection, project: str) -> tuple[str, int]:
    name = table(db)
    if name:
        row = db.execute(f"SELECT state, version FROM {name} WHERE project_id=?", (project,)).fetchone()
        if row:
            value, version = row
            if (value not in ("active", "archived", "trash")
                    or type(version) is not int or not 1 <= version <= _MAX_VERSION):
                raise catalog.CatalogError("Invalid project state")
            return value, version
    return "active", 0


def change(
    db: sqlite3.Connection, actor: str, project: str, action: str, expected: int,
) -> tuple[str, int]:
    if (not isinstance(action, str) or action not in _TRANSITIONS
            or type(expected) is not int or not 0 <= expected <= _MAX_VERSION):
        raise ValueError("Invalid project change")
    if db.execute("PRAGMA user_version").fetchone()[0] < 19:
        raise catalog.CatalogError("Upgrade project storage first")
    # Restore needs to check ownership even when every normal role is suspended.
    if (not isinstance(actor, str) or not re.fullmatch("[0-9a-f]{32}", actor)
            or not records.valid_project_id(project) or not db.execute(
                "SELECT 1 FROM projects WHERE id=? AND owner_id=?", (project, actor),
            ).fetchone()):
        raise PermissionError("Project unavailable")
    current, version = state(db, project)
    target = _TRANSITIONS[action].get(current)
    if target is None or version != expected:
        raise Conflict
    if version == _MAX_VERSION:
        raise catalog.CatalogError("Project version exhausted")
    db.execute(
        "INSERT INTO project_lifecycle (project_id, state, version) VALUES (?,?,?) "
        "ON CONFLICT(project_id) DO UPDATE SET state=excluded.state, version=excluded.version",
        (project, target, version + 1),
    )
    if target == "trash":
        # An approval button from before suspension must not publish after recovery.
        db.execute("DELETE FROM mix_previews WHERE project_id=?", (project,))
    return target, version + 1
