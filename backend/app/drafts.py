"""Private prompt variants and per-write receipts share the caller's catalog transaction."""
from __future__ import annotations

import hashlib
import json
import sqlite3
from uuid import UUID, uuid4

from . import records, roles

_SCOPE = "author_id=? AND project_id=? AND kind=?"


class ConflictError(RuntimeError):
    """A request ID changed meaning, or its base never existed in this private scope."""


def _check(fields: dict) -> str:
    if fields.keys() != {"id", "revision", "requestId", "text", "settings"}:
        raise ValueError
    draft, revision, request = fields["id"], fields["revision"], fields["requestId"]
    if type(revision) is not int or revision < 0 or (draft is None) != (revision == 0):
        raise ValueError
    if draft is not None and not records.valid_project_id(draft):
        raise ValueError
    if not isinstance(request, str) or len(request) != 36 or str(UUID(request)) != request.lower():
        raise ValueError
    settings = fields["settings"]
    if not isinstance(settings, dict) or settings.keys() != {"model", "voice", "seconds"}:
        raise ValueError
    for value, limit in ((fields["text"], 10000), (settings["model"], 128), (settings["voice"], 128)):
        if not isinstance(value, str) or len(value) > limit or "\0" in value:
            raise ValueError
        value.encode("utf-8")  # Reject lone surrogates before binding any draft values.
    seconds = settings["seconds"]
    if seconds is not None and (type(seconds) is not int or not 1 <= seconds <= 600):
        raise ValueError
    return request.lower()


def _save(db: sqlite3.Connection, scope: tuple[str, str, str], fields: dict) -> tuple[str, int]:
    request = _check(fields)
    # Retain the acknowledgment, not another copy of the author's old words.
    payload = json.dumps({**fields, "requestId": request}, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(payload.encode()).digest()
    prior = db.execute(
        f"SELECT id, revision, digest FROM draft_requests WHERE {_SCOPE} AND request_id=?",
        (*scope, request),
    ).fetchone()
    if prior:
        if prior["digest"] != digest:
            raise ConflictError
        return prior["id"], prior["revision"]

    draft, revision = fields["id"], fields["revision"]
    if draft is not None:
        current = db.execute(f"SELECT revision FROM drafts WHERE {_SCOPE} AND id=?", (*scope, draft)).fetchone()
        if current is None or revision > current["revision"]:
            raise ConflictError
        # Another device advanced this draft. Keep its latest words and give
        # this device its own ID for further changes, even on a retry.
        if revision < current["revision"]:
            draft = None

    settings = fields["settings"]
    content = (fields["text"], settings["model"], settings["voice"], settings["seconds"])
    if draft is None:
        draft, revision = uuid4().hex, 1
        db.execute(
            "INSERT INTO drafts (author_id,project_id,kind,id,revision,text,model,voice,seconds) "
            "VALUES (?,?,?,?,?,?,?,?,?)", (*scope, draft, revision, *content),
        )
    else:
        revision += 1
        db.execute(
            f"UPDATE drafts SET revision=?, text=?, model=?, voice=?, seconds=? WHERE {_SCOPE} AND id=?",
            (revision, *content, *scope, draft),
        )
    db.execute(
        "INSERT INTO draft_requests (author_id,project_id,kind,id,revision,request_id,digest) "
        "VALUES (?,?,?,?,?,?,?)", (*scope, draft, revision, request, digest),
    )
    return draft, revision


def command(
    db: sqlite3.Connection, actor: str, project: str, kind: str, fields: dict | None,
) -> dict:
    # Losing the Editor role also ends access to receipts for earlier writes.
    roles.require(db, actor, project, "editTimeline")
    if kind not in ("voice", "music", "sfx"):
        raise ValueError
    scope = (actor, project, kind)
    result = {}
    if fields is not None:
        result["savedId"], result["savedRevision"] = _save(db, scope, fields)

    # A replay returns the original acknowledgment alongside *current*
    # variants. The private receipt sequence never touches project activity.
    rows = db.execute(
        "SELECT id, revision, text, model, voice, seconds FROM drafts "
        "JOIN draft_requests USING (author_id,project_id,kind,id,revision) "
        f"WHERE {_SCOPE} ORDER BY sequence DESC", scope,
    )
    result["drafts"] = [
        {"id": row["id"], "revision": row["revision"], "text": row["text"],
         "settings": {key: row[key] for key in ("model", "voice", "seconds")}}
        for row in rows
    ]
    return result
