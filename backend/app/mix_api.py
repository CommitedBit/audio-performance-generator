"""Render one saved revision and approve only the private preview returned to that session."""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import threading

from fastapi import Request, Response
from fastapi.responses import JSONResponse

from . import catalog, grants, mix_approvals, mixdown, records, sessions, story_audio, story_documents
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


def render(request: Request, project_id: str, *, preview: bool = False) -> Response:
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
            if preview and db.execute("PRAGMA user_version").fetchone()[0] < 17:
                return error(503, "Mix approval unavailable")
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
            save = preview and result.status_code == 200
            with catalog.connect(path, read_only=not save) as db:
                current = _approver(db, request, project_id)
                if isinstance(current, Response):
                    return current
                if save:
                    # The baseline and pending audio must describe the same instant.
                    # Keep the original tag even if the timeline has since advanced.
                    token = request.cookies[COOKIE]
                    handle = mix_approvals.preview(db, current, project_id, token, tag, result.body)
                    result.headers["X-Story-Mix-Preview"] = handle
                    approved = mix_approvals.status(db, project_id)
                    if approved:
                        result.headers["X-Story-Approved-Version"] = approved["version"]
                return result
        finally:
            _mix_slot.release()
    except mix_approvals.ExpiredSession:
        return error(401, "Sign in required")
    except PermissionError:
        return error(403, "Action unavailable")
    except ValueError:
        return error(422, "Mix unavailable")
    except (catalog.CatalogError, sqlite3.Error, OSError):
        return error(503, "Mix unavailable")


def approval(request: Request, project_id: str) -> Response:
    path = configuration(request)
    if isinstance(path, Response):
        return path
    write = request.method == "POST"
    try:
        # Recheck the grant under the same writer lock as the actual approval.
        # A request from a second tab cannot promote a different preview.
        with catalog.connect(path, read_only=not write) as db:
            actor = _approver(db, request, project_id)
            if isinstance(actor, Response):
                return actor
            if request.scope["query_string"] or "range" in request.headers:
                return error(400, "Unexpected mix parameters")
            if db.execute("PRAGMA user_version").fetchone()[0] < 17:
                return error(503, "Mix approval unavailable")
            if write:
                tags = request.headers.getlist("if-match")
                handles = request.headers.getlist("x-story-mix-preview")
                hashes = request.headers.getlist("x-story-mix-sha256")
                if not tags:
                    return error(428, "Preview version required")
                if (len(tags) != 1 or len(handles) != 1 or len(hashes) != 1
                        or not re.fullmatch("[0-9a-f]{32}", handles[0])
                        or not re.fullmatch("[0-9a-f]{64}", hashes[0])):
                    return error(400, "Expected one complete preview")
                approved = mix_approvals.approve(
                    db, actor, project_id, request.cookies[COOKIE], handles[0], tags[0], hashes[0],
                )
            else:
                approved = mix_approvals.status(db, project_id)
            return JSONResponse({"approved": approved}, headers=NO_STORE)
    except mix_approvals.ExpiredSession:
        return error(401, "Sign in required")
    except mix_approvals.Conflict:
        return error(409, "Preview changed. Preview again before approving.")
    except PermissionError:
        return error(403, "Action unavailable")
    except (catalog.CatalogError, sqlite3.Error, OSError, ValueError):
        return error(503, "Mix approval unavailable")
