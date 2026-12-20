"""Read one authorized offline package without holding SQLite during file I/O."""
from __future__ import annotations

import json
import sqlite3
import time
from dataclasses import dataclass

from fastapi import Request, Response
from fastapi.responses import JSONResponse

from . import catalog, drafts, grants, roles, sessions, story_audio, story_documents
from .session_api import COOKIE, NO_STORE, configuration, error


def require(db: sqlite3.Connection, actor: str, project: str) -> str:
    if db.execute("PRAGMA user_version").fetchone()[0] < 12:
        raise catalog.CatalogError("Upgrade offline storage first")
    role = roles.require(db, actor, project, "editTimeline")
    grants.require(db, actor, project, "offline")
    return role


def current(db: sqlite3.Connection, project: str, tags: list[str]) -> bool:
    try:
        return len(tags) == 1 and story_documents.changed_story(db, project, tags[0]) is None
    except (ValueError, story_documents.StaleRevision):
        return False


@dataclass(frozen=True)
class _Snapshot:
    actor: str
    role: str
    document: dict
    tag: str
    audio: list[story_audio.Attachment]


def _snapshot(db: sqlite3.Connection, request: Request, project: str) -> _Snapshot | Response:
    identity = sessions.current_in(db, request.cookies.get(COOKIE))
    if not identity or request.headers.getlist("x-story-account") != [identity["id"]]:
        return error(401, "Sign in required")
    if request.headers.getlist("x-story-project") != [project]:
        raise PermissionError
    actor = identity["id"]
    role = require(db, actor, project)
    if request.query_params or "range" in request.headers:
        return error(400, "Expected a complete download")

    # open_story checks the entire link set. Use the document's first-use
    # order, never the author's personal library or unplaced takes.
    raw, tag = story_documents.open_story(db, actor, project)
    document = json.loads(raw)
    durations = {c["audioId"]: c["sourceDuration"] for c in document["project"]["clips"]}
    pins = {source: (suffix, digest) for source, suffix, digest in db.execute(
        "SELECT m.source_id, h.suffix, h.sha256 FROM project_audio p "
        "JOIN media m ON m.id=p.media_id JOIN recording_hashes h ON h.media_id=m.id WHERE p.project_id=?",
        (project,),
    )}
    audio = [story_audio.Attachment(source, duration, pins.get(source)) for source, duration in durations.items()]
    return _Snapshot(actor, role, document, tag, audio)


def manifest(request: Request, project_id: str) -> Response:
    path = configuration(request)
    if isinstance(path, Response):
        return path
    try:
        with catalog.connect(path, read_only=True) as db:
            selected = _snapshot(db, request, project_id)
        if isinstance(selected, Response):
            return selected
        audio = []
        for item in selected.audio:
            _, digest, size = item.measure()
            audio.append({"audioId": item.source, "duration": item.duration, "sha256": digest, "bytes": size})

        # Measuring a long story can outlast a grant or a login. Return only
        # the latest private variants in the same snapshot as the final check.
        with catalog.connect(path, read_only=True) as db:
            latest = _snapshot(db, request, project_id)
            if isinstance(latest, Response):
                return latest
            if latest != selected:
                return error(412, "Project changed")
            checked = int(time.time() * 1000)
            personal = {kind: drafts.command(db, latest.actor, project_id, kind, None)["drafts"]
                        for kind in ("voice", "music", "sfx")}
        return JSONResponse({
            "accountId": latest.actor, "role": latest.role, "checkedAt": checked,
            "document": latest.document, "etag": latest.tag, "revision": int(latest.tag[1:].split("-", 1)[0]),
            "audio": audio, "drafts": personal,
        }, headers={**NO_STORE, "ETag": latest.tag, "X-Story-Role": latest.role})
    except PermissionError:
        return error(403, "Action unavailable")
    except FileNotFoundError:
        return error(404, "unknown audio id")
    except ValueError:
        return error(422, "recording damaged")
    except (sqlite3.Error, catalog.CatalogError, OSError):
        return error(503, "Download unavailable")
