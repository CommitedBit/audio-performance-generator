"""Project a role-specific view and authorize each operation in its write transaction."""
from __future__ import annotations

import sqlite3

from . import roles

_DEFAULTS = {"track-voice": "Voice", "track-sfx": "SFX", "track-music": "Music"}


def _tracks(db: sqlite3.Connection, project: str) -> list[dict[str, str]]:
    # Existing projects start with the editor's default track names. Reading
    # an older project must not write new records just to display them.
    names = dict(db.execute("SELECT track_id, name FROM track_names WHERE project_id = ?", (project,)))
    return [
        {"id": key, "type": key.removeprefix("track-"), "name": names.get(key, default)}
        for key, default in _DEFAULTS.items()
    ]


def _rename(db: sqlite3.Connection, actor: str, project: str, fields: dict[str, str]) -> None:
    roles.require(db, actor, project, "editTimeline")
    if fields.keys() != {"trackId", "previousName", "name"}:
        raise ValueError("invalid rename")
    track_id = fields["trackId"]
    name = fields["name"].strip()
    if track_id not in _DEFAULTS or not 1 <= len(name) <= 80 or "\x00" in name:
        raise ValueError("invalid track")
    current = next(track for track in _tracks(db, project) if track["id"] == track_id)
    if current["name"] != fields["previousName"]:
        raise roles.ConflictError("track name changed")
    db.execute(
        "INSERT INTO track_names (project_id, track_id, name) VALUES (?, ?, ?) "
        "ON CONFLICT (project_id, track_id) DO UPDATE SET name = excluded.name",
        (project, track_id, name),
    )


def _view(db: sqlite3.Connection, actor: str, project: str) -> dict:
    role = roles.require(db, actor, project, "listen")
    title = db.execute("SELECT title FROM projects WHERE id = ?", (project,)).fetchone()[0]
    actions = roles.actions(role)
    # A Listener must never receive the working timeline as a fallback when
    # there is no approved mix. Fetch private data only for entitled roles.
    view = {"id": project, "title": title, "role": role, "actions": actions, "mix": None}
    if "readTimeline" in actions:
        view["tracks"] = _tracks(db, project)
    if "manageMembers" in actions:
        view["members"] = roles.members(db, actor, project)
    return view


def command(
    db: sqlite3.Connection, actor: str, project: str, resource: str, fields: dict[str, str] | None,
) -> dict:
    """Keep the permission check, mutation and returned view on the same snapshot."""
    if resource == "tracks":
        if fields is None:
            roles.require(db, actor, project, "readTimeline")
            return {"tracks": _tracks(db, project)}
        _rename(db, actor, project, fields)
    elif resource == "members":
        if fields is None:
            return {"members": roles.members(db, actor, project)}
        if fields.keys() != {"accountId", "previousRole", "role"}:
            raise ValueError("invalid membership change")
        roles.change(db, actor, project, account_id=fields["accountId"],
                     previous_role=fields["previousRole"], role=fields["role"])
    elif resource != "access" or fields is not None:
        raise ValueError("invalid project operation")
    return _view(db, actor, project)
