"""Only a successful Owner restore returns a document, as a new live revision."""
from __future__ import annotations

import re
import sqlite3
from pathlib import Path

from fastapi import Request, Response
from fastapi.responses import JSONResponse

from . import catalog, mix_api, roles, story_documents, versions
from .session_api import NO_STORE, configuration, error


def _owner(db: sqlite3.Connection, request: Request, project: str) -> str | Response:
    actor = mix_api.scoped_actor(db, request, project)
    if isinstance(actor, Response):
        return actor
    roles.require(db, actor, project, "manageMembers")
    if db.execute("PRAGMA user_version").fetchone()[0] < 18:
        return error(503, "Version history unavailable")
    return actor


def _revision(value: str) -> int:
    if not re.fullmatch("[1-9][0-9]{0,18}", value) or int(value) >= 2**63:
        raise ValueError
    return int(value)


def _tag(values: list[str]) -> bool:
    return len(values) == 1 and re.fullmatch(r'"[1-9][0-9]{0,18}-[0-9a-f]{64}"', values[0]) is not None


def _play(path: Path, request: Request, project: str, revision: int, tag: str, clips: list, sources: dict) -> Response:
    # Use the same memory limit as a live mix. No SQLite lock spans the
    # render. Another device can remove the last name while it runs.
    if not mix_api.render_slot.acquire(blocking=False):
        return error(429, "Another mix is rendering. Try again shortly.")
    try:
        result = mix_api.render_snapshot(clips, sources, tag)
        with catalog.connect(path, read_only=True) as db:
            actor = _owner(db, request, project)
            if isinstance(actor, Response):
                return actor
            # Even a failed render can identify a recording. Recheck the
            # selected revision and its pins before returning either result.
            _, current, pins = versions.snapshot(db, project, revision)
            if current != tag or pins != sources:
                raise story_documents.StaleRevision
        return result
    finally:
        mix_api.render_slot.release()


def history(
    request: Request, project: str, number: str | None = None, fields: dict[str, str] | None = None,
) -> Response:
    path = configuration(request)
    if isinstance(path, Response):
        return path
    try:
        # Listing and naming also retire obsolete automatic copies. A play
        # request only reads the selected version and checks its deadline.
        with catalog.connect(path, read_only=number is not None and fields is None) as db:
            actor = _owner(db, request, project)
            if isinstance(actor, Response):
                return actor
            if "range" in request.headers:
                return error(400, "Expected a complete version")
            if number is None:
                params = request.query_params
                if params and (list(params) != ["before"] or len(params.getlist("before")) != 1):
                    return error(400, "Expected one page cursor")
                before = _revision(params["before"]) if params else None
                return JSONResponse(versions.list_versions(db, project, before=before), headers=NO_STORE)

            if request.scope["query_string"]:
                return error(400, "Unexpected version parameters")
            revision = _revision(number)
            tags = request.headers.getlist("if-match")
            if not tags:
                return error(428, "Version required")
            if not _tag(tags):
                return error(400, "Expected one version")
            if fields is not None:
                if fields.keys() != {"name", "previousName"}:
                    return error(400, "Expected name and previousName")
                versions.set_name(db, project, revision, tags[0], fields["name"] or None, fields["previousName"] or None)
                return Response(status_code=204, headers=NO_STORE)
            document, tag, sources = versions.snapshot(db, project, revision)
            if tags[0] != tag:
                raise story_documents.StaleRevision

        return _play(path, request, project, revision, tag, document["project"]["clips"], sources)
    except PermissionError:
        return error(403, "Action unavailable")
    except story_documents.StaleRevision:
        return error(409, "Version changed. Refresh history.")
    except LookupError:
        return error(404, "Version unavailable")
    except ValueError:
        return error(400, "Invalid version request")
    except (catalog.CatalogError, sqlite3.Error, OSError):
        return error(503, "Version history unavailable")


def restore(request: Request, project: str, number: str) -> Response:
    """Select only server-held bytes. A retry cannot apply twice to the same live head."""
    path = configuration(request)
    if isinstance(path, Response):
        return path
    try:
        with catalog.connect(path, read_only=True) as db:
            actor = _owner(db, request, project)
            if isinstance(actor, Response):
                return actor
            if request.scope["query_string"] or "range" in request.headers:
                return error(400, "Unexpected restore parameters")
            revision = _revision(number)
            matches = request.headers.getlist("if-match")
            targets = request.headers.getlist("x-story-version")
            if not matches or not targets:
                return error(428, "Current and selected versions required")
            if not _tag(matches) or not _tag(targets):
                return error(400, "Expected exactly two version tags")
            _, current = story_documents.open_story(db, actor, project)
            if current != matches[0]:
                raise story_documents.StaleRevision
            _, selected, sources = versions.snapshot(db, project, revision)
            if selected != targets[0] or selected == current:
                raise story_documents.StaleRevision

        # The project can contain many recordings. Never block other writers
        # on disk reads or silently adopt replacement bytes as an old take.
        try:
            verified = all(item.pin is not None and item.verify() == item.pin for item in sources.values())
        except (OSError, ValueError):
            verified = False

        with catalog.connect(path, read_only=not verified) as db:
            actor = _owner(db, request, project)
            if isinstance(actor, Response):
                return actor
            if not verified:
                return error(422, "A recording is unavailable")
            raw, tag = versions.restore(db, actor, project, revision, selected, current, sources)
        return Response(raw, media_type="application/json", headers={
            **NO_STORE, "ETag": tag, "X-Story-Role": "owner", "X-Story-Version": selected,
        })
    except PermissionError:
        return error(403, "Action unavailable")
    except story_documents.StaleRevision:
        return error(409, "Story changed. Refresh history before restoring.")
    except LookupError:
        return error(404, "Version unavailable")
    except ValueError:
        return error(400, "Invalid restore request")
    except (catalog.CatalogError, sqlite3.Error, OSError):
        return error(503, "Restore unavailable")
