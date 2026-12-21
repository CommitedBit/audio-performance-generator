"""Render an approver's selected revision without publishing it or saving another recording."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import threading

from fastapi import Request, Response
from fastapi.responses import JSONResponse

from . import catalog, grants, mixdown, records, sessions, story_audio, story_documents
from .session_api import COOKIE, NO_STORE, configuration, error

_mix_slot = threading.Lock()


def _approver(db: sqlite3.Connection, request: Request, project: str) -> str | Response:
    identity = sessions.current_in(db, request.cookies.get(COOKIE))
    if not identity or request.headers.getlist("x-story-account") != [identity["id"]]:
        return error(401, "Sign in required")
    if request.headers.getlist("x-story-project") != [project] or not records.valid_project_id(project):
        raise PermissionError
    grants.require(db, identity["id"], project, "approveMix")
    return identity["id"]


def _recording_error(source: str) -> Response:
    return JSONResponse({"detail": "Recording unavailable", "audioId": source}, status_code=422, headers=NO_STORE)


def _mix(clips: list[dict], sources: dict[str, story_audio.Attachment], tag: str) -> Response:
    for item in sources.values():
        if item.pin is None:
            return _recording_error(item.source)
    try:
        wav = mixdown.render(clips, sources)
    except mixdown.RecordingError as exc:
        source = getattr(exc, "source", None)
        if isinstance(source, str) and source in sources:
            return _recording_error(source)
        return error(422, "Mix unavailable")
    except ValueError:
        return error(422, "Mix unavailable")
    except OSError:
        # A file PermissionError is a storage failure. Only catalog checks
        # determine whether the caller has lost approval rights.
        return error(503, "Mix unavailable")
    return Response(wav, media_type="audio/wav", headers={
        **NO_STORE, "X-Story-Version": tag, "X-Story-Mix-SHA256": hashlib.sha256(wav).hexdigest(),
    })


def render(request: Request, project_id: str) -> Response:
    path = configuration(request)
    if isinstance(path, Response):
        return path
    try:
        with catalog.connect(path, read_only=True) as db:
            actor = _approver(db, request, project_id)
            if isinstance(actor, Response):
                return actor
            if request.scope["query_string"] or "range" in request.headers:
                return error(400, "Expected a complete mix")
            matches = request.headers.getlist("if-match")
            if not matches:
                return error(428, "Project version required")
            raw, tag = story_documents.open_story(db, actor, project_id)
            if matches != [tag]:
                return error(412, "Project changed")
            clips = json.loads(raw)["project"]["clips"]
            sources = story_audio.attachments(db, project_id, clips)

        # An edit must never wait for the renderer. The selected revision stays
        # fixed, but authority to receive it (or a missing source ID) can lapse.
        if not _mix_slot.acquire(blocking=False):
            return error(429, "Another mix is rendering. Try again shortly.")
        try:
            result = _mix(clips, sources, tag)
        finally:
            _mix_slot.release()
        with catalog.connect(path, read_only=True) as db:
            current = _approver(db, request, project_id)
            return current if isinstance(current, Response) else result
    except PermissionError:
        return error(403, "Action unavailable")
    except ValueError:
        return error(422, "Mix unavailable")
    except (catalog.CatalogError, sqlite3.Error, OSError):
        return error(503, "Mix unavailable")
