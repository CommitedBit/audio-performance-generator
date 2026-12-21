"""Disclose grants separately to the Editor, project Owner and voice sample owner."""
from __future__ import annotations

import sqlite3

from . import grants, roles


def _enabled(value: str) -> bool:
    if value not in ("true", "false"):
        raise ValueError("invalid permission state")
    return value == "true"


def _editors(db: sqlite3.Connection, owner: str, project: str) -> list[dict]:
    # The project Owner manages three switches. Other people's voice grants
    # and sample identifiers must not travel with this list.
    rows = db.execute(
        "SELECT m.account_id, c.login, a.kind, g.permission FROM memberships m "
        "JOIN credentials c ON c.account_id = m.account_id JOIN accounts a ON a.id = m.account_id "
        "LEFT JOIN editor_grants g ON g.project_id = m.project_id AND g.account_id = m.account_id "
        "AND g.grantor_id = ? WHERE m.project_id = ? AND m.role = 'editor' ORDER BY c.login",
        (owner, project),
    )
    editors: dict[str, dict] = {}
    for uid, login, kind, permission in rows:
        editor = editors.setdefault(uid, {
            "id": uid, "login": login, "full": kind == "full", "approveMix": False, "offline": False, "copy": False,
        })
        if permission and (permission != "copy" or editor["full"]):
            editor[permission] = True
    return list(editors.values())


def project_permissions(
    db: sqlite3.Connection, actor: str, project: str, fields: dict[str, str] | None,
) -> dict:
    role = roles.require(db, actor, project, "editTimeline")
    if fields is not None:
        if fields.keys() != {"accountId", "permission", "enabled"}:
            raise ValueError("invalid permission request")
        grants.change(db, actor, project, account_id=fields["accountId"],
                      permission=fields["permission"], enabled=_enabled(fields["enabled"]))
    view = {"id": project, "role": role, "effective": grants.effective(db, actor, project)}
    if role == "owner":
        view["editors"] = _editors(db, actor, project)
    return view


def voice_permissions(db: sqlite3.Connection, actor: str, fields: dict[str, str] | None) -> dict:
    if fields is not None:
        if fields.keys() != {"voiceId", "accountId", "projectId", "enabled"}:
            raise ValueError("invalid voice permission request")
        grants.change(db, actor, fields["projectId"], account_id=fields["accountId"], permission="voice",
                      enabled=_enabled(fields["enabled"]), voice_id=fields["voiceId"])

    # A sample owner can approve use without joining the project. Show only
    # their own samples and the same opaque references they were given.
    rows = db.execute(
        "SELECT m.id, m.source_id, g.project_id, g.account_id FROM media m "
        "LEFT JOIN voice_grants g ON g.voice_id = m.id AND g.grantor_id = m.owner_id "
        "WHERE m.owner_id = ? AND m.kind = 'voice' ORDER BY m.source_id, g.project_id, g.account_id",
        (actor,),
    )
    voices: dict[str, dict] = {}
    for voice_id, label, project, account in rows:
        voice = voices.setdefault(voice_id, {"id": voice_id, "label": label, "grants": []})
        if project is not None:
            voice["grants"].append({"projectId": project, "accountId": account})
    return {"voices": list(voices.values())}
