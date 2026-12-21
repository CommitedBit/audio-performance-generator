"""Owner history. The caller checks permissions and holds the catalog transaction."""
from __future__ import annotations

import sqlite3
import time
import unicodedata

from . import catalog, roles, story_audio, story_documents, story_format

_RETENTION = 30 * 86400
_PAGE = 20


def now() -> int:
    return int(time.time())


def _check_head(db: sqlite3.Connection, project: str) -> int | None:
    head = db.execute("SELECT revision FROM story_documents WHERE project_id=?", (project,)).fetchone()
    if not head:
        story_documents._saved(db, project)
        return None
    if type(head[0]) is not int or not 0 < head[0] < 2**53:
        raise catalog.CatalogError("Invalid current revision")
    for table in ("story_versions", "retired_versions"):
        if db.execute(f"SELECT 1 FROM {table} WHERE project_id=? AND revision>=? LIMIT 1",
                      (project, head[0])).fetchone():
            raise catalog.CatalogError("Invalid current revision")
    if db.execute(
        "SELECT 1 FROM version_names n LEFT JOIN story_versions v USING (project_id, revision) "
        "WHERE n.project_id=? AND n.revision!=? AND v.revision IS NULL LIMIT 1", (project, head[0]),
    ).fetchone():
        raise catalog.CatalogError("Missing named version")
    return head[0]


def prune(db: sqlite3.Connection, project: str, timestamp: int) -> None:
    """Expire only superseded snapshots. Never delete a recording or an edit receipt."""
    _check_head(db, project)
    expired = db.execute(
        "SELECT v.project_id, v.revision FROM story_versions v "
        "LEFT JOIN version_names n USING (project_id, revision) "
        "WHERE v.project_id=? AND n.revision IS NULL AND typeof(v.superseded_at)='integer' "
        "AND v.superseded_at BETWEEN 0 AND ?", (project, timestamp - _RETENTION),
    ).fetchall()
    if not expired:
        return
    # For a pre-marker take the last historical link can be the only proof it
    # was already shared. Keep that fact without granting access to the media.
    db.executemany(
        "INSERT INTO past_placements (media_id, first_revision) "
        "SELECT a.media_id, a.revision FROM version_audio a "
        "JOIN generation_jobs j ON j.media_id=a.media_id AND j.project_id=a.project_id "
        "WHERE a.project_id=? AND a.revision=? "
        "ON CONFLICT(media_id) DO UPDATE SET first_revision=min(first_revision,excluded.first_revision)",
        expired,
    )
    # Remember that a revision existed. Otherwise loss of the current row
    # could turn this back into a revision-zero project after expiry.
    db.execute(
        "INSERT INTO retired_versions VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET "
        "revision=max(revision,excluded.revision)", (project, max(row[1] for row in expired)),
    )
    db.executemany("DELETE FROM version_audio WHERE project_id=? AND revision=?", expired)
    db.executemany("DELETE FROM story_versions WHERE project_id=? AND revision=?", expired)


def _name(value: str) -> str:
    if (not isinstance(value, str) or not 1 <= len(value.strip()) <= 80
            or any(unicodedata.category(c) in ("Cc", "Cs") for c in value)):
        raise ValueError("Invalid version name")
    # Browser trim() also strips the byte-order mark. Persisting that
    # discrepancy would make a saved name impossible to confirm exactly.
    trimmed = value.strip()
    if trimmed.strip("\ufeff") != trimmed:
        raise ValueError("Invalid version name")
    return trimmed


def _entry(db: sqlite3.Connection, project: str, revision: int, timestamp: int) -> tuple[dict, dict]:
    row = db.execute(
        "SELECT body, NULL FROM story_documents WHERE project_id=? AND revision=? "
        "UNION ALL SELECT body, superseded_at FROM story_versions WHERE project_id=? AND revision=?",
        (project, revision, project, revision),
    ).fetchall()
    if not row:
        raise LookupError
    if len(row) != 1 or type(revision) is not int or not 0 < revision < 2**53:
        raise catalog.CatalogError("Invalid version")
    raw, superseded = row[0]
    named = db.execute(
        "SELECT name, version FROM version_names WHERE project_id=? AND revision=?", (project, revision),
    ).fetchone()
    if superseded is not None:
        # Restrict stored timestamps to the browser's representable Date range.
        if type(superseded) is not int or not 0 <= superseded <= 8_640_000_000_000:
            raise catalog.CatalogError("Invalid history timestamp")
        if not named and superseded <= timestamp - _RETENTION:
            raise LookupError
    tag = story_documents._etag(raw, revision)
    try:
        document = story_format.decode(raw)
        if document["project"]["id"] != project or story_format.encode(document) != raw:
            raise ValueError
        if named and (_name(named["name"]) != named["name"] or named["version"] != tag):
            raise ValueError
    except ValueError as exc:
        raise catalog.CatalogError("Invalid saved version") from exc
    return document, {"revision": revision, "version": tag, "name": named["name"] if named else None,
                      "supersededAt": superseded}


def list_versions(db: sqlite3.Connection, project: str, *, before: int | None = None) -> dict:
    timestamp = now()
    prune(db, project, timestamp)
    rows = db.execute(
        "SELECT revision FROM (SELECT revision FROM story_documents WHERE project_id=? "
        "UNION ALL SELECT revision FROM story_versions WHERE project_id=?) "
        "WHERE (? IS NULL OR revision<?) ORDER BY revision DESC LIMIT ?",
        (project, project, before, before, _PAGE + 1),
    ).fetchall()
    return {"versions": [_entry(db, project, row[0], timestamp)[1] for row in rows[:_PAGE]],
            "more": len(rows) > _PAGE}


def set_name(
    db: sqlite3.Connection, project: str, revision: int, match: str, name: str | None, previous_name: str | None,
) -> None:
    timestamp = now()
    _, entry = _entry(db, project, revision, timestamp)
    if entry["version"] != match or entry["name"] != previous_name:
        raise story_documents.StaleRevision
    if name is None:
        db.execute("DELETE FROM version_names WHERE project_id=? AND revision=?", (project, revision))
    else:
        db.execute(
            "INSERT INTO version_names (project_id, revision, name, version) VALUES (?,?,?,?) "
            "ON CONFLICT(project_id, revision) DO UPDATE SET name=excluded.name",
            (project, revision, _name(name), match),
        )
    # Removing a name does not reset the automatic retention clock.
    prune(db, project, timestamp)


def snapshot(
    db: sqlite3.Connection, project: str, revision: int,
) -> tuple[dict, str, dict[str, story_audio.Attachment]]:
    """Capture the pins, not the bytes. Rendering verifies the files outside the transaction."""
    _check_head(db, project)
    return _snapshot_at(db, project, revision, now())


def _snapshot_at(
    db: sqlite3.Connection, project: str, revision: int, timestamp: int,
) -> tuple[dict, str, dict[str, story_audio.Attachment]]:
    document, entry = _entry(db, project, revision, timestamp)
    clips = document["project"]["clips"]
    if entry["supersededAt"] is None:
        saved = story_documents._saved(db, project)
        if not saved or saved[1] != revision:
            raise catalog.CatalogError("Missing current document")
        return document, entry["version"], story_audio.attachments(db, project, clips)

    durations = {c["audioId"]: c["sourceDuration"] for c in clips}
    rows = db.execute(
        "SELECT m.kind, m.source_id, h.suffix, h.sha256 FROM version_audio a "
        "LEFT JOIN media m ON m.id=a.media_id LEFT JOIN recording_hashes h ON h.media_id=a.media_id "
        "WHERE a.project_id=? AND a.revision=?", (project, revision),
    ).fetchall()
    if {(r[0], r[1]) for r in rows} != {("audio", source) for source in durations}:
        raise catalog.CatalogError("Inconsistent historical recordings")
    sources = {source: story_audio.Attachment(source, durations[source], (suffix, digest) if suffix else None)
               for _, source, suffix, digest in rows}
    return document, entry["version"], sources


def restore(
    db: sqlite3.Connection, actor: str, project: str, revision: int, selected: str, expected: str,
    sources: dict[str, story_audio.Attachment],
) -> tuple[bytes, str]:
    """Recheck the selection and previously verified pins under the caller's writer lock."""
    roles.require(db, actor, project, "manageMembers")
    if db.execute("PRAGMA user_version").fetchone()[0] < 18:
        raise catalog.CatalogError("Upgrade version storage first")
    # Use one deadline for selection and pruning, even at the 30-day boundary.
    timestamp = now()
    current = _check_head(db, project)
    if current is None:
        raise LookupError
    document, tag, pins = _snapshot_at(db, project, revision, timestamp)
    if selected != tag or sources != pins:
        raise story_documents.StaleRevision
    if any(item.pin is None for item in pins.values()):
        raise catalog.CatalogError("Missing historical recording hash")
    if current >= 2**53 - 1:
        raise catalog.CatalogError("Invalid next revision")
    if revision >= current or expected != _snapshot_at(db, project, current, timestamp)[1]:
        raise story_documents.StaleRevision

    # The project can recover a previously placed take even if its author
    # has since left. A normal PUT must never gain that authority.
    media = {row[0] for row in db.execute(
        "SELECT media_id FROM version_audio WHERE project_id=? AND revision=?", (project, revision),
    )}
    return story_documents._replace(db, document, current, media, changed=True, timestamp=timestamp)
