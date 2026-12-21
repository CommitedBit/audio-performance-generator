"""Project permissions are checked within the transaction that uses them."""
from __future__ import annotations

import re
import sqlite3

from . import lifecycle
from .records import valid_project_id

_ACTIONS = {
    "owner": ("manageMembers", "readTimeline", "editTimeline", "generate", "listen"),
    "editor": ("readTimeline", "editTimeline", "generate", "listen"),
    "viewer": ("readTimeline", "listen"),
    "listener": ("listen",),
}
_ASSIGNABLE = ("editor", "viewer", "listener")
_DENIED = "project access denied"


class ConflictError(RuntimeError):
    """The owner was looking at an outdated membership."""


def _valid_id(value: str) -> bool:
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{32}", value) is not None


def actions(role: str) -> list[str]:
    return list(_ACTIONS.get(role, ())) if isinstance(role, str) else []


def require(db: sqlite3.Connection, actor_id: str, project_id: str, action: str) -> str:
    if not _valid_id(actor_id) or not valid_project_id(project_id):
        raise PermissionError(_DENIED)
    row = db.execute(
        "SELECT CASE WHEN p.owner_id = ? THEN 'owner' ELSE m.role END "
        "FROM projects p LEFT JOIN memberships m ON m.project_id = p.id AND m.account_id = ? "
        "WHERE p.id = ?",
        (actor_id, actor_id, project_id),
    ).fetchone()
    if row is None or action not in actions(row[0]) or lifecycle.state(db, project_id)[0] == "trash":
        raise PermissionError(_DENIED)
    return row[0]


def members(db: sqlite3.Connection, actor_id: str, project_id: str) -> list[dict[str, str]]:
    require(db, actor_id, project_id, "manageMembers")
    rows = db.execute(
        "SELECT m.account_id AS id, c.login, m.role FROM memberships m "
        "JOIN credentials c ON c.account_id = m.account_id WHERE m.project_id = ? ORDER BY c.login",
        (project_id,),
    )
    return [dict(row) for row in rows]


def change(
    db: sqlite3.Connection, actor_id: str, project_id: str, *,
    account_id: str, previous_role: str, role: str,
) -> None:
    require(db, actor_id, project_id, "manageMembers")
    if not _valid_id(account_id):
        raise ValueError("invalid account id")
    if previous_role not in _ASSIGNABLE or role not in (*_ASSIGNABLE, "remove"):
        raise ValueError("invalid project role")

    current = db.execute(
        "SELECT m.role, c.login FROM memberships m JOIN credentials c ON c.account_id = m.account_id "
        "WHERE m.project_id = ? AND m.account_id = ?",
        (project_id, account_id),
    ).fetchone()
    if current is None or account_id == actor_id:
        raise PermissionError(_DENIED)
    if current["role"] != previous_role:
        raise ConflictError("project membership changed")

    if role == "remove":
        db.execute("DELETE FROM memberships WHERE project_id = ? AND account_id = ?", (project_id, account_id))
    else:
        # Deleting a membership cascades. A demotion keeps the row, so
        # explicitly end every grant before a later promotion can reuse it.
        if role != previous_role and db.execute("PRAGMA user_version").fetchone()[0] >= 5:
            db.execute("DELETE FROM editor_grants WHERE project_id = ? AND account_id = ?", (project_id, account_id))
            db.execute("DELETE FROM voice_grants WHERE project_id = ? AND account_id = ?", (project_id, account_id))
        db.execute(
            "UPDATE memberships SET role = ? WHERE project_id = ? AND account_id = ?",
            (role, project_id, account_id),
        )
    # Earlier offers could otherwise grant access again after the owner revokes it.
    db.execute("DELETE FROM invitations WHERE project_id = ? AND login = ?", (project_id, current["login"]))
