"""Read completed private takes from the catalog without discovering or contacting providers."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from . import records, roles, story_audio

_PAGE_SIZE = 20
# A source ID alone proves neither ownership nor the project of origin.
_OWN = (
    " FROM generation_jobs j JOIN media m ON m.id=j.media_id AND m.kind='audio' "
    "AND m.owner_id=j.account_id AND m.source_id=j.audio_id "
    "JOIN private_takes t ON t.media_id=m.id AND t.project_id=j.project_id "
    "WHERE j.account_id=? AND j.project_id=? AND j.status='done' "
)
# Removing a clip does not make a recording private again. It can remain
# audible in an earlier revision or an independent copy. Both media_id
# columns are NOT NULL. Read each set once instead of scanning the entire
# history for every take while holding the catalog lock.
_UNPLACED = (
    "AND m.id NOT IN (SELECT media_id FROM project_audio) "
    "AND m.id NOT IN (SELECT media_id FROM version_audio) "
)


def page(db: sqlite3.Connection, actor: str, project: str, before: str | None = None) -> dict | None:
    roles.require(db, actor, project, "generate")
    query = "SELECT j.audio_id AS audioId, j.kind, j.duration, j.finished_at AS finishedAt" + _OWN + _UNPLACED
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
        "SELECT m.id, j.duration, j.mime" + _OWN + _UNPLACED + "AND j.audio_id=?", (actor, project, source),
    ).fetchone()
    if row is None:
        return None
    # Unplaced jobs predate a timeline fingerprint. Never create one on a read.
    pin = db.execute("SELECT suffix, sha256 FROM recording_hashes WHERE media_id=?", (row["id"],)).fetchone()
    audio = story_audio.Attachment(source, row["duration"], (pin[0], pin[1]) if pin else None)
    return Preview(row["id"], row["mime"], audio)
