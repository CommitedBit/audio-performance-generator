"""Project a role-specific view and authorize each operation in its write transaction."""
from __future__ import annotations

import sqlite3

from . import catalog, mix_approvals, roles, story_documents


def _view(db: sqlite3.Connection, actor: str, project: str) -> dict:
    role = roles.require(db, actor, project, "listen")
    title = db.execute("SELECT title FROM projects WHERE id = ?", (project,)).fetchone()[0]
    actions = roles.actions(role)
    # A Listener must never receive the working timeline as a fallback when
    # there is no approved mix. Fetch private data only for entitled roles.
    view = {"id": project, "title": title, "role": role, "actions": actions, "mix": None}
    try:
        publication = mix_approvals.published(db, project)
    except (catalog.CatalogError, sqlite3.OperationalError):
        # Even a version SQLite cannot decode must not block a revocation.
        publication = None
    if publication:
        view["mix"] = {"sha256": publication[1]}
    if "readTimeline" in actions:
        try:
            view["tracks"] = story_documents.tracks(db, project)
        except catalog.CatalogError:
            # An unavailable snapshot must not prevent or roll back a
            # membership revocation. Never substitute an empty timeline.
            if "manageMembers" not in actions:
                raise
            view["timelineUnavailable"] = True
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
            return {"tracks": story_documents.tracks(db, project)}
        roles.require(db, actor, project, "editTimeline")
        story_documents.rename_track(db, project, fields)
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
