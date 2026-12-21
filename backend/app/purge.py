"""Forget a project in the caller's writer transaction. Media can still belong to a copy."""
from __future__ import annotations

import re
import sqlite3
import time

from . import catalog, lifecycle, records


def delete(db: sqlite3.Connection, actor: str, project: str, expected: int) -> None:
    if type(expected) is not int or not 0 <= expected < 2**53:
        raise ValueError("Invalid project version")
    if db.execute("PRAGMA user_version").fetchone()[0] < 20:
        raise catalog.CatalogError("Upgrade project storage first")
    # Ordinary role checks deliberately deny everyone in Trash, including the owner.
    if (not isinstance(actor, str) or not re.fullmatch("[0-9a-f]{32}", actor)
            or not records.valid_project_id(project) or not db.execute(
                "SELECT 1 FROM projects WHERE id=? AND owner_id=?", (project, actor),
            ).fetchone()):
        raise PermissionError("Project unavailable")
    if lifecycle.state(db, project) != ("trash", expected):
        raise lifecycle.Conflict

    # A legacy take may have no job, but a completed job must have its own
    # private scope. Otherwise a prompt could survive or be removed from another story.
    if db.execute(
        "SELECT 1 FROM generation_jobs j LEFT JOIN private_takes t USING(media_id) "
        "WHERE j.media_id IS NOT NULL AND (j.project_id=? OR t.project_id=?) "
        "AND j.project_id IS NOT t.project_id", (project, project),
    ).fetchone():
        raise catalog.CatalogError("Inconsistent take ownership")
    db.execute("INSERT INTO deleted_projects VALUES (?,?)", (project, int(time.time())))
    # Detach even never-placed takes. Without a surviving marker, these would
    # become personal library recordings when the project link disappears.
    takes = "SELECT media_id FROM private_takes WHERE project_id=?"
    db.execute(f"INSERT INTO retired_takes (media_id) {takes}", (project,))
    for table in ("take_placements", "past_placements"):
        db.execute(f"DELETE FROM {table} WHERE media_id IN ({takes})", (project,))

    # Memberships cascade to grants, jobs to interruptions, and the final
    # project delete to drafts, their receipts, both mixes and lifecycle.
    for table in (
        "invitations", "memberships", "track_names", "media_relays", "version_names",
        "version_audio", "story_versions", "retired_versions", "timeline_edits",
        "story_documents", "project_audio", "project_activity", "generation_jobs", "private_takes",
    ):
        db.execute(f"DELETE FROM {table} WHERE project_id=?", (project,))
    db.execute("DELETE FROM projects WHERE id=?", (project,))
