"""The current project snapshot and its playback permissions share one transaction."""
from __future__ import annotations

import hashlib
import sqlite3
import time

from . import catalog, records, roles, story_audio, story_format

_DEFAULTS = {"track-voice": "Voice", "track-sfx": "SFX", "track-music": "Music"}


class StaleRevision(Exception):
    """Another writer has already committed a different revision."""


def _legacy_tracks(db: sqlite3.Connection, project: str) -> list[dict]:
    names = dict(db.execute("SELECT track_id, name FROM track_names WHERE project_id = ?", (project,)))
    return [
        {"id": key, "type": key.removeprefix("track-"), "name": names.get(key, default)}
        for key, default in _DEFAULTS.items()
    ]


def _check_no_history(db: sqlite3.Connection, project: str) -> None:
    # A missing document may have lost its last current clip before it
    # disappeared. Starting over at revision zero would reuse its history.
    prefix = catalog.history_prefix(db)
    if prefix is not None and db.execute(
        f"SELECT 1 FROM {prefix}story_versions WHERE project_id=? LIMIT 1", (project,),
    ).fetchone():
        raise catalog.CatalogError("Missing project document")


def _saved(db: sqlite3.Connection, project: str) -> tuple[dict, int] | None:
    if db.execute("PRAGMA user_version").fetchone()[0] < 8:
        # A legacy rename must not silently diverge from a parked snapshot.
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='_saved_v8_story_documents'").fetchone() and (
            db.execute("SELECT 1 FROM _saved_v8_story_documents WHERE project_id=?", (project,)).fetchone()
        ):
            raise catalog.CatalogError("Project document parked")
        _check_no_history(db, project)
        return None
    row = db.execute(
        "SELECT d.body, d.revision, p.title FROM story_documents d JOIN projects p ON d.project_id=p.id "
        "WHERE d.project_id=?", (project,),
    ).fetchone()
    if row is None:
        # Surviving links rule out a title-only project. Do not show
        # editable default tracks for a missing timeline.
        if not story_audio.linked(db, project, []):
            raise catalog.CatalogError("Missing project document")
        _check_no_history(db, project)
        return None
    try:
        document = story_format.decode(row["body"])
    except ValueError as exc:
        raise catalog.CatalogError("Invalid saved story") from exc
    data = document["project"]
    if (data["id"] != project or data["name"] != row["title"]
            or not story_audio.linked(db, project, data["clips"])):
        raise catalog.CatalogError("Inconsistent saved story")
    return document, row["revision"]


def _retain(db: sqlite3.Connection, project: str, revision: int) -> None:
    # The caller verified this exact body and its current playback links.
    # Copy both under the same write lock before either can be replaced.
    # Historical links protect media but never authorize a playback request.
    if db.execute("PRAGMA user_version").fetchone()[0] < 9:
        raise catalog.CatalogError("Upgrade story storage before editing")
    if revision == 0:
        return
    saved = db.execute(
        "INSERT INTO story_versions (project_id, revision, body, superseded_at) "
        "SELECT project_id, revision, body, ? FROM story_documents WHERE project_id=? AND revision=?",
        (int(time.time()), project, revision),
    )
    if saved.rowcount != 1:
        raise catalog.CatalogError("Missing story revision")
    db.execute(
        "INSERT INTO version_audio (project_id, revision, media_id) "
        "SELECT project_id, ?, media_id FROM project_audio WHERE project_id=?", (revision, project),
    )


def tracks(db: sqlite3.Connection, project: str) -> list[dict]:
    """Caller has already checked readTimeline."""
    saved = _saved(db, project)
    return saved[0]["project"]["tracks"] if saved else _legacy_tracks(db, project)


def rename_track(db: sqlite3.Connection, project: str, fields: dict[str, str]) -> None:
    """The existing track panel and full-document updates must agree on the next ETag."""
    if fields.keys() != {"trackId", "previousName", "name"}:
        raise ValueError("invalid rename")
    track_id = fields["trackId"]
    name = fields["name"].strip()
    saved = _saved(db, project)
    current = saved[0]["project"]["tracks"] if saved else _legacy_tracks(db, project)
    target = next((track for track in current if track["id"] == track_id), None)
    if target is None or not 1 <= len(name) <= 80 or "\x00" in name:
        raise ValueError("invalid track")
    if target["name"] != fields["previousName"]:
        raise roles.ConflictError("track name changed")
    if saved:
        _retain(db, project, saved[1])
        target["name"] = name
        db.execute("UPDATE story_documents SET body=?, revision=revision+1 WHERE project_id=?",
                   (story_format.encode(saved[0]), project))
    else:
        db.execute(
            "INSERT INTO track_names (project_id, track_id, name) VALUES (?, ?, ?) "
            "ON CONFLICT (project_id, track_id) DO UPDATE SET name = excluded.name",
            (project, track_id, name),
        )


def _snapshot(document: dict, revision: int) -> tuple[bytes, str]:
    # Title-only projects have no document revision yet. Their existing
    # track names can change before the first full save.
    raw = story_format.encode(document)
    return raw, f'"{revision}-{hashlib.sha256(raw).hexdigest()}"'


def _current(db: sqlite3.Connection, project: str) -> tuple[dict, int]:
    saved = _saved(db, project)
    if saved:
        return saved
    title = db.execute("SELECT title FROM projects WHERE id=?", (project,)).fetchone()[0]
    return {"schemaVersion": 1, "project": {
        "id": project, "name": title, "tracks": _legacy_tracks(db, project), "clips": [],
    }}, 0


def open_story(db: sqlite3.Connection, actor: str, project: str) -> tuple[bytes, str]:
    roles.require(db, actor, project, "readTimeline")
    return _snapshot(*_current(db, project))


def save(
    db: sqlite3.Connection, actor: str, document: dict, project: str | None, expected: str | None,
) -> tuple[bytes, str]:
    """POST creates a private project. PUT requires the exact revision the caller opened."""
    story_format.validate(document)
    data = document["project"]
    if project is None:
        try:
            project = records.create_project(db, actor, data["name"], project_id=data["id"])
        except sqlite3.IntegrityError as exc:
            raise roles.ConflictError("Project already exists") from exc
        revision = 0
    else:
        role = roles.require(db, actor, project, "editTimeline")
        if data["id"] != project:
            raise ValueError("Project ID mismatch")
        current, revision = _current(db, project)
        if expected != _snapshot(current, revision)[1]:
            raise StaleRevision
        if role != "owner" and data["name"] != current["project"]["name"]:
            raise PermissionError("Only the owner can rename a project")

    # Resolve against the previous set of attachments. Never authorize a
    # source by first inserting the link that would grant access to it.
    media = story_audio.resolve(db, actor, project, data["clips"])
    raw, etag = _snapshot(document, revision + 1)
    _retain(db, project, revision)
    db.execute("UPDATE projects SET title=? WHERE id=?", (data["name"], project))
    db.execute("DELETE FROM project_audio WHERE project_id=?", (project,))
    db.executemany("INSERT INTO project_audio (project_id, media_id) VALUES (?,?)",
                   ((project, media_id) for media_id in media))
    db.execute(
        "INSERT INTO story_documents (project_id, revision, body) VALUES (?,?,?) "
        "ON CONFLICT (project_id) DO UPDATE SET revision=excluded.revision, body=excluded.body",
        (project, revision + 1, raw),
    )
    return raw, etag
