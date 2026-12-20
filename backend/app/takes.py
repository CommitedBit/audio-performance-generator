"""Read completed private takes from the catalog without discovering or contacting providers."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from . import catalog, records, roles, story_audio

_PAGE_SIZE = 20
# A source ID alone proves neither ownership nor the project of origin.
_SOURCES = (
    " FROM generation_jobs j JOIN media m ON m.id=j.media_id AND m.kind='audio' "
    "AND m.owner_id=j.account_id AND m.source_id=j.audio_id "
    "JOIN private_takes t ON t.media_id=m.id AND t.project_id=j.project_id "
)
_OWN = _SOURCES + "WHERE j.account_id=? AND j.project_id=? AND j.status='done' "
# Removing a clip does not make a recording private again. It can remain
# audible in an earlier revision or an independent copy. Both media_id
# columns are NOT NULL. Read each set once instead of scanning the entire
# history for every take while holding the catalog lock.
_UNPLACED = (
    "m.id NOT IN (SELECT media_id FROM project_audio) "
    "AND m.id NOT IN (SELECT media_id FROM version_audio) "
)


def _never_shared(db: sqlite3.Connection) -> str:
    # Legacy placements can predate the one-use receipt. Expiry of their last
    # document must not put them back in the author's unpublished queue.
    table = catalog.installed_table(db, 18, "past_placements")
    return _UNPLACED + (f"AND m.id NOT IN (SELECT media_id FROM {table}) " if table else "")


def _unplaced(db: sqlite3.Connection) -> str:
    # A parked marker still protects against a take reappearing after the
    # last retained revision that mentioned its clip has expired.
    table = catalog.installed_table(db, 14, "take_placements")
    condition = "AND " + _never_shared(db)
    if table:
        condition += f"AND m.id NOT IN (SELECT media_id FROM {table} WHERE clip_id IS NOT NULL) "
    return condition


def page(db: sqlite3.Connection, actor: str, project: str, before: str | None = None) -> dict | None:
    roles.require(db, actor, project, "generate")
    query = "SELECT j.audio_id AS audioId, j.kind, j.duration, j.finished_at AS finishedAt" + _OWN + _unplaced(db)
    args = (actor, project)
    if before is not None:
        if not records.valid_project_id(before):
            raise ValueError
        # A take placed between pages is still a valid boundary for its
        # author. A take from someone else's list must not be a cursor.
        cursor = db.execute(
            "SELECT j.finished_at" + _OWN + "AND j.audio_id=?", (*args, before),
        ).fetchone()
        if cursor is None:
            return None
        query += "AND (j.finished_at, j.audio_id) < (?, ?) "
        args = (*args, cursor[0], before)
    rows = db.execute(
        query + "ORDER BY j.finished_at DESC, j.audio_id DESC LIMIT ?", (*args, _PAGE_SIZE + 1),
    ).fetchall()
    items = [dict(row) for row in rows[:_PAGE_SIZE]]
    return {"takes": items, "next": items[-1]["audioId"] if len(rows) > _PAGE_SIZE else None}


@dataclass(frozen=True)
class Preview:
    media_id: str
    mime: str
    audio: story_audio.Attachment


def preview(db: sqlite3.Connection, actor: str, project: str, source: str) -> Preview | None:
    roles.require(db, actor, project, "generate")
    if not records.valid_project_id(source):
        return None
    row = db.execute(
        "SELECT m.id, j.duration, j.mime" + _OWN + _unplaced(db) + "AND j.audio_id=?", (actor, project, source),
    ).fetchone()
    if row is None:
        return None
    # Unplaced jobs predate a timeline fingerprint. Never create one on a read.
    pin = db.execute("SELECT suffix, sha256 FROM recording_hashes WHERE media_id=?", (row["id"],)).fetchone()
    audio = story_audio.Attachment(source, row["duration"], (pin[0], pin[1]) if pin else None)
    return Preview(row["id"], row["mime"], audio)


def placement(db: sqlite3.Connection, actor: str, project: str, source: str) -> sqlite3.Row:
    """Resolve one original job or its own receipt under the caller's write lock."""
    roles.require(db, actor, project, "editTimeline")
    if not records.valid_project_id(source):
        raise PermissionError
    # A take linked through an older release has no placement receipt and
    # cannot be treated as a new private recording or a retry of this action.
    row = db.execute(
        "WITH mine AS (SELECT m.id, j.kind, j.duration, j.mime" + _OWN + "AND j.audio_id=?) "
        "SELECT m.*, p.prompt, p.clip_id FROM mine m LEFT JOIN take_placements p ON p.media_id=m.id "
        "WHERE p.clip_id IS NOT NULL OR (" + _never_shared(db) + ")", (actor, project, source),
    ).fetchone()
    if row is None:
        raise PermissionError
    return row


def placed(db: sqlite3.Connection, project: str, clip: dict, base: int) -> sqlite3.Row | None:
    """Check a prior author's recording and receipt without granting access to their unplaced work."""
    # A PUT can restore an old clip with its original marker after removal.
    # It cannot be a first placement if a prior version already used the audio.
    table = catalog.installed_table(db, 18, "past_placements")
    if table and db.execute(
        f"SELECT 1 FROM {table} p JOIN media m ON m.id=p.media_id "
        "WHERE m.kind='audio' AND m.source_id=? AND p.first_revision<=?", (clip["audioId"], base),
    ).fetchone():
        return None
    return db.execute(
        "SELECT j.kind, j.duration, p.prompt" + _SOURCES +
        "JOIN take_placements p ON p.media_id=m.id JOIN recording_hashes h ON h.media_id=m.id "
        "WHERE j.status='done' AND j.project_id=? AND j.audio_id=? AND p.clip_id=? "
        "AND (h.suffix,j.mime) IN (('.wav','audio/wav'),('.mp3','audio/mpeg')) "
        "AND NOT EXISTS (SELECT 1 FROM version_audio v WHERE v.project_id=j.project_id "
        "AND v.revision<=? AND v.media_id=m.id)", (project, clip["audioId"], clip["id"], base),
    ).fetchone()


def require_placed(db: sqlite3.Connection, actor: str, project: str, added: set[str]) -> None:
    """A generic timeline PUT must not publish a new private job by source ID."""
    if not added or db.execute("PRAGMA user_version").fetchone()[0] < 14:
        return
    # Existing timeline edits usually add nothing. Only consult old versions
    # when an added job could have been placed by an earlier release.
    rows = db.execute(
        "SELECT j.media_id, j.audio_id FROM generation_jobs j LEFT JOIN take_placements p USING (media_id) "
        "WHERE j.account_id=? AND j.project_id=? AND j.status='done' AND p.clip_id IS NULL",
        (actor, project),
    )
    pending = {media for media, source in rows if source in added}
    if pending:
        pending.difference_update(row[0] for row in db.execute(
            "SELECT media_id FROM version_audio WHERE project_id=?", (project,),
        ))
        table = catalog.installed_table(db, 18, "past_placements")
        if pending and table:
            pending.difference_update(row[0] for row in db.execute(
                f"SELECT p.media_id FROM {table} p JOIN generation_jobs j ON j.media_id=p.media_id "
                "WHERE j.project_id=? AND j.account_id=?", (project, actor),
            ))
        if pending:
            raise PermissionError
