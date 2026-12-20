"""Subtract later removals from an isolated recovery copy. Never import new authority."""
from __future__ import annotations

import sqlite3

from . import catalog, lifecycle, purge, records

_COUNTS = {
    "deletedProjects": "projects", "memberships": "memberships", "editorGrants": "editor_grants",
    "voiceGrants": "voice_grants", "mixes": "approved_mixes",
}
# Compare stable identities across catalogs. Row IDs are local deletion handles
# only. Process membership first so changed roles lose all their grants.
_ACCESS = {
    "memberships": "SELECT m.rowid, m.account_id, m.role, a.kind FROM memberships m "
                   "JOIN accounts a ON a.id=m.account_id WHERE m.project_id=?",
    "editor_grants": "SELECT rowid, account_id, permission, grantor_id FROM editor_grants WHERE project_id=?",
    "voice_grants": "SELECT g.rowid, g.account_id, g.voice_id, g.grantor_id, m.owner_id, m.kind, m.source_id "
                    "FROM voice_grants g JOIN media m ON m.id=g.voice_id WHERE g.project_id=?",
    # Even a replacement with identical WAV bytes has a new approval ID.
    "approved_mixes": "SELECT rowid, id, actor_id, version, sha256 FROM approved_mixes WHERE project_id=?",
}


def _counts(db: sqlite3.Connection) -> dict[str, int]:
    return {key: db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] for key, table in _COUNTS.items()}


def _deletions(db: sqlite3.Connection, later: sqlite3.Connection) -> int:
    added = 0
    for project, deleted_at in later.execute("SELECT project_id, deleted_at FROM deleted_projects"):
        if not records.valid_project_id(project) or later.execute(
            "SELECT 1 FROM projects WHERE id=?", (project,),
        ).fetchone():
            raise catalog.CatalogError("Inconsistent deletion record")
        if records.deleted(db, project):
            continue
        row = db.execute("SELECT owner_id FROM projects WHERE id=?", (project,)).fetchone()
        if row is None:
            # Even a story created and deleted entirely after the cutoff can
            # have delayed create requests on a disconnected device.
            db.execute("INSERT INTO deleted_projects VALUES (?,?)", (project, deleted_at))
        else:
            state, version = lifecycle.state(db, project)
            if state != "trash":
                _, version = lifecycle.change(db, row[0], project, "trash", version)
            purge.delete(db, row[0], project, version)
            db.execute("UPDATE deleted_projects SET deleted_at=? WHERE project_id=?", (deleted_at, project))
        added += 1
    return added


def _suspend(db: sqlite3.Connection, later: sqlite3.Connection, project: str, owner: str) -> int:
    state, version = lifecycle.state(later, project)
    if state != "trash":
        return 0
    old, previous = lifecycle.state(db, project)
    if old != "trash":
        _, previous = lifecycle.change(db, owner, project, "trash", previous)
    # Never reuse an earlier Trash confirmation after a restore/trash cycle.
    if previous < version:
        db.execute("UPDATE project_lifecycle SET version=? WHERE project_id=?", (version, project))
    return int(old != "trash")


def apply(db: sqlite3.Connection, later: sqlite3.Connection | None) -> dict[str, int]:
    """Caller holds the writer and authenticates the optional later catalog's lineage."""
    before = _counts(db)
    added = _deletions(db, later) if later is not None else 0
    suspended = uncertain = 0
    for project, owner in db.execute("SELECT id, owner_id FROM projects"):
        known = later is not None and later.execute(
            "SELECT 1 FROM projects WHERE id=? AND owner_id=?", (project, owner),
        ).fetchone() is not None
        if known:
            suspended += _suspend(db, later, project, owner)
        else:
            uncertain += 1
        for table, query in _ACCESS.items():
            keep = {row[1:] for row in later.execute(query, (project,))} if known else set()
            rows = db.execute(query, (project,)).fetchall()
            db.executemany(f"DELETE FROM {table} WHERE rowid=?", ((r[0],) for r in rows if r[1:] not in keep))
    # Include removals by purge and foreign key cascades, each counted once.
    result = {key: before[key] - value for key, value in _counts(db).items()}
    result.update(newTombstones=added, suspendedProjects=suspended, uncertainProjects=uncertain)
    return result
