"""Individual Editor permissions within the caller's catalog transaction."""
from __future__ import annotations

import re
import sqlite3

from . import lifecycle, records, roles

_PROJECT = ("approveMix", "offline", "copy")
_DENIED = "permission unavailable"


def _check_ids(*values: str | None) -> None:
    if any(not isinstance(v, str) or not re.fullmatch(r"[0-9a-f]{32}", v) for v in values):
        raise ValueError("invalid catalog id")


def _check_permission(permission: str, voice_id: str | None) -> None:
    if permission == "voice":
        _check_ids(voice_id)
    elif permission not in _PROJECT or voice_id is not None:
        raise ValueError("invalid permission")


def _full(db: sqlite3.Connection, account_id: str) -> bool:
    row = db.execute("SELECT 1 FROM accounts WHERE id = ? AND kind = 'full'", (account_id,)).fetchone()
    return row is not None


def change(
    db: sqlite3.Connection, actor_id: str, project_id: str, *,
    account_id: str, permission: str, enabled: bool, voice_id: str | None = None,
) -> None:
    _check_ids(actor_id, account_id)
    if not records.valid_project_id(project_id):
        raise ValueError("invalid project id")
    _check_permission(permission, voice_id)
    if type(enabled) is not bool:
        raise ValueError("enabled must be a boolean")
    if permission == "voice" and not enabled and lifecycle.state(db, project_id)[0] == "trash":
        # The sample owner keeps the right to withdraw consent while the
        # Editor is suspended. Restoring a project must not renew it.
        removed = db.execute(
            "DELETE FROM voice_grants WHERE project_id=? AND account_id=? AND voice_id=? AND grantor_id=? "
            "AND EXISTS (SELECT 1 FROM media WHERE id=? AND kind='voice' AND owner_id=?)",
            (project_id, account_id, voice_id, actor_id, voice_id, actor_id),
        )
        if not removed.rowcount:
            raise PermissionError(_DENIED)
        return
    if roles.require(db, account_id, project_id, "editTimeline") != "editor":
        raise PermissionError(_DENIED)

    # A sample owner need not be a member. Project ownership alone gives
    # no authority over another person's voice.
    if permission == "voice":
        if not db.execute(
            "SELECT 1 FROM media WHERE id = ? AND owner_id = ? AND kind = 'voice'", (voice_id, actor_id)
        ).fetchone():
            raise PermissionError(_DENIED)
        table, column, key = "voice_grants", "voice_id", voice_id
    else:
        roles.require(db, actor_id, project_id, "manageMembers")
        if permission == "copy" and not _full(db, account_id):
            raise PermissionError(_DENIED)
        table, column, key = "editor_grants", "permission", permission

    if enabled:
        # A new owner can explicitly replace a grant from the former owner.
        db.execute(
            f"INSERT INTO {table} (project_id, account_id, {column}, grantor_id) VALUES (?, ?, ?, ?) "
            f"ON CONFLICT (project_id, account_id, {column}) DO UPDATE SET grantor_id = excluded.grantor_id "
            "WHERE grantor_id <> excluded.grantor_id",
            (project_id, account_id, key, actor_id),
        )
    else:
        db.execute(
            f"DELETE FROM {table} WHERE project_id = ? AND account_id = ? AND {column} = ?",
            (project_id, account_id, key),
        )


def effective(db: sqlite3.Connection, actor_id: str, project_id: str) -> dict:
    """Recheck ownership at use time and expose only authorized catalog identifiers."""
    _check_ids(actor_id)
    if not records.valid_project_id(project_id):
        raise ValueError("invalid project id")
    role = roles.require(db, actor_id, project_id, "editTimeline")
    if role == "owner":
        allowed = _PROJECT
        voices = db.execute(
            "SELECT id FROM media WHERE kind = 'voice' AND owner_id = ? ORDER BY id", (actor_id,)
        )
    else:
        allowed = {
            row[0] for row in db.execute(
                "SELECT g.permission FROM editor_grants g JOIN projects p ON p.id = g.project_id "
                "WHERE g.project_id = ? AND g.account_id = ? AND g.grantor_id = p.owner_id",
                (project_id, actor_id),
            )
        }
        voices = db.execute(
            "SELECT m.id FROM voice_grants g JOIN media m ON m.id = g.voice_id "
            "WHERE g.project_id = ? AND g.account_id = ? AND g.grantor_id = m.owner_id "
            "AND m.kind = 'voice' ORDER BY m.id",
            (project_id, actor_id),
        )
    return {
        "approveMix": "approveMix" in allowed,
        "offline": "offline" in allowed,
        "copy": "copy" in allowed and _full(db, actor_id),
        "voices": [row[0] for row in voices],
    }


def require(
    db: sqlite3.Connection, actor_id: str, project_id: str, permission: str, *, voice_id: str | None = None,
) -> None:
    _check_permission(permission, voice_id)
    access = effective(db, actor_id, project_id)
    allowed = voice_id in access["voices"] if permission == "voice" else access[permission]
    if not allowed:
        raise PermissionError(_DENIED)
