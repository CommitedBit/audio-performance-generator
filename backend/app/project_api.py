"""Catalog metadata and one-use invitations, accessible only through the gateway."""
from __future__ import annotations

import asyncio
import re
import sqlite3
from pathlib import Path
from time import monotonic, time

from fastapi import APIRouter, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from starlette.requests import ClientDisconnect
from starlette.routing import get_route_path

from . import (
    activity,
    catalog,
    downloads,
    drafts,
    invitations,
    lifecycle,
    media_access,
    mix_api,
    permission_api,
    project_access,
    purge,
    records,
    roles,
    sessions,
    story_documents,
    story_format,
    takes,
    version_api,
)
from .session_api import COOKIE, NO_STORE, configuration, error, json_fields

router = APIRouter()
PROJECTS = "/v1/projects"
VOICE_PERMISSIONS = "/v1/voice-permissions"
INVITE = "/v1/invitations"
ACCEPT = INVITE + "/accept"
_STORY = PROJECTS + "/{project_id}"
_DRAFTS = _STORY + "/drafts/{kind}"
_PLACE = _STORY + "/takes/{audio_id}/place"
_EDITS = _STORY + "/edits"
_ACTIVITY = _STORY + "/activity"
# Cancelled polls can still occupy WebKit's HTTP/1 connections. Yield
# those slots to queued saves and reopens after four polling intervals.
LIVE_WAIT = 1.2
LIVE_INTERVAL = 0.3
_LIVE_HEADERS = {
    "X-Story-Live": "1", "X-Story-Activity": "1", "X-Story-Merge": "1",
    "X-Story-Append": "1", "X-Story-Watch": "1",
}


def handles(path: str) -> bool:
    # Keep unrelated and nested service paths behind the legacy key.
    return any(route.path_regex.fullmatch(path) for route in router.routes)


def _visible(db: sqlite3.Connection) -> str:
    # An older installation has no lifecycle rows. A downgraded installation
    # can still have a parked table and must enforce its suspensions.
    states = lifecycle.table(db) or "(SELECT NULL AS project_id, NULL AS state, NULL AS version WHERE 0)"
    return (
        "SELECT p.id, p.title, CASE WHEN p.owner_id = :actor THEN 'owner' ELSE m.role END AS role, "
        "l.state, l.version AS stateVersion "
        "FROM projects p LEFT JOIN memberships m ON m.project_id = p.id AND m.account_id = :actor "
        f"LEFT JOIN {states} l ON l.project_id = p.id "
        "WHERE (p.owner_id = :actor OR m.account_id IS NOT NULL) "
        "AND (l.state IS NULL OR l.state IN ('active', 'archived') "
        "OR (:recovery AND l.state = 'trash' AND p.owner_id = :actor))"
    )


def _projects(db: sqlite3.Connection, actor: str) -> list[dict]:
    rows = db.execute(
        f"SELECT id, title, role FROM ({_visible(db)}) ORDER BY title COLLATE NOCASE, id",
        {"actor": actor, "recovery": False},
    )
    return [dict(row) for row in rows]


def _library(db: sqlite3.Connection, actor: str, project: str | None = None) -> list[dict]:
    # Sort on the projected value. A hidden edit must not reorder a Listener's stories.
    rows = db.execute(
        f"WITH visible AS ({_visible(db)}) "
        "SELECT p.id, p.title, p.role, p.state, p.stateVersion, "
        "CASE WHEN p.role != 'listener' THEN a.updated_at END AS updatedAt, "
        "CASE WHEN p.role != 'listener' THEN COALESCE(d.revision, 0) END AS revision "
        "FROM visible p LEFT JOIN project_activity a ON a.project_id = p.id "
        "LEFT JOIN story_documents d ON d.project_id = p.id "
        "WHERE :project IS NULL OR p.id = :project ORDER BY updatedAt DESC, p.title COLLATE NOCASE, p.id",
        {"actor": actor, "project": project, "recovery": True},
    )
    projects = [dict(row) for row in rows]
    for item in projects:
        # An untouched project has the original wire format and version zero.
        if item["stateVersion"] is None:
            del item["state"], item["stateVersion"]
    # Show only live grants from this project's current owner. Guest
    # Editors can receive offline access but never permission to copy.
    if any(p["role"] == "editor" for p in projects):
        copy_available = db.execute("PRAGMA user_version").fetchone()[0] >= 11
        permitted = {tuple(r) for r in db.execute(
            "SELECT g.project_id, g.permission FROM editor_grants g JOIN projects p ON p.id = g.project_id "
            "JOIN accounts a ON a.id = g.account_id WHERE g.account_id = ? AND g.grantor_id = p.owner_id "
            "AND (g.permission = 'offline' OR (g.permission = 'copy' AND a.kind = 'full'))", (actor,),
        )}
        for item in projects:
            if item["role"] != "editor":
                continue
            if copy_available and (item["id"], "copy") in permitted:
                item["canCopy"] = True
            if (item["id"], "offline") in permitted:
                item["canDownload"] = True
    return projects


def _issue(db: sqlite3.Connection, actor: str, fields: dict[str, str]) -> str:
    if fields.keys() == {"login", "kind"} and fields["kind"] == "full":
        return invitations.issue(db, actor, fields["login"])
    if fields.keys() == {"login", "kind", "projectId", "role"} and fields["kind"] == "project":
        return invitations.issue(db, actor, fields["login"], project_id=fields["projectId"], role=fields["role"])
    raise ValueError("invalid invitation")


def _command(
    path: Path, route: str, project_id: str | None, fields: dict | None, token: str | None, expected: list[str],
    match: list[str], resource: str | None, bases: list[str], recovery: list[str], title_merge: list[str],
) -> Response:
    connection = catalog.connect(path, read_only=True) if route == _ACTIVITY else catalog.connect(path)
    with connection as db:
        # A v2 catalog can still serve sessions, but must not accept new
        # projects until sharing and membership checks are installed.
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version < 3:
            raise catalog.CatalogError("Sharing unavailable")
        identity = sessions.current_in(db, token)
        if route == ACCEPT and fields is not None and fields.keys() != {"code"}:
            if fields.keys() != {"code", "login", "password"}:
                raise ValueError("invalid acceptance")
            if identity:
                raise ValueError("cannot create an account while signed in")
            # A revoked cookie carries no identity. Do not lock a signed-out
            # browser out of signup until the cookie expires.
            if expected:
                return error(401, "Check the current session")
            result = invitations.redeem(db, fields["code"], login=fields["login"], password=fields["password"])
            return JSONResponse(result, headers=NO_STORE)
        # The optional account header is only a stale-tab guard. The cookie
        # identifies the actor even when a client also has the service key.
        if not identity or ((expected or route in (_PLACE, _EDITS, _ACTIVITY)) and expected != [identity["id"]]):
            return error(401, "Sign in required")
        actor = identity["id"]
        if route in ("lifecycle", "purge"):
            if not expected:
                return error(401, "Sign in required")
            if not re.fullmatch(r"0|[1-9][0-9]{0,15}", fields.get("stateVersion", "")):
                raise ValueError("Invalid project state version")
            previous = int(fields["stateVersion"])
            if route == "purge":
                if (fields.keys() != {"confirmation", "stateVersion"}
                        or fields["confirmation"] != "delete-project-and-named-versions"):
                    raise ValueError("Confirm permanent project deletion")
                purge.delete(db, actor, project_id, previous)
                return Response(status_code=204, headers={
                    **NO_STORE, "X-Story-Purge": "1", "X-Story-Project": project_id,
                })
            if fields.keys() != {"action", "stateVersion"}:
                raise ValueError("Invalid project change")
            state, number = lifecycle.change(db, actor, project_id, fields["action"], previous)
            return JSONResponse(
                {"id": project_id, "state": state, "stateVersion": number},
                headers={**NO_STORE, "X-Story-Lifecycle": "1"},
            )
        if route == _ACTIVITY:
            if version < 16:
                raise catalog.CatalogError("Activity unavailable")
            roles.require(db, actor, project_id, "editTimeline")
            if not match:
                return error(428, "Open the project before sharing activity.")
            peers = activity.exchange(db, path, project_id, actor, token, fields, match)
            return JSONResponse({"peers": peers}, headers=NO_STORE)
        if route == "copy":
            if not match:
                return error(428, "Open the project before copying.")
            raw, tag = story_documents.copy_project(db, actor, project_id, fields, match)
            updated = db.execute("SELECT updated_at FROM project_activity WHERE project_id = ?",
                                 (fields["id"],)).fetchone()[0]
            return Response(raw, status_code=201, media_type="application/json", headers={
                **NO_STORE, "ETag": tag, "X-Story-Role": "owner", "X-Story-Updated-At": str(updated),
            })
        if route == _DRAFTS:
            if version < 12:
                raise catalog.CatalogError("Private drafts unavailable")
            return JSONResponse(drafts.command(db, actor, project_id, resource, fields), headers=NO_STORE)
        if route in ("library", "title"):
            if version < 10:
                raise catalog.CatalogError("Project library unavailable")
            if route == "library":
                # A cached list or a later local reinspection must never
                # move an Editor's deadline. Date this grant snapshot here.
                headers = dict(NO_STORE)
                if lifecycle.table(db):
                    headers["X-Story-Lifecycle"] = "1" if version >= 19 else "0"
                if version >= 20:
                    headers["X-Story-Purge"] = "1"
                if version >= 12 and expected == [actor]:
                    headers["X-Story-Account"] = actor
                    headers["X-Story-Checked-At"] = str(int(time() * 1000))
                return JSONResponse({"projects": _library(db, actor)}, headers=headers)
            tag = story_documents.rename_title(db, actor, project_id, fields, match=match)
            row, = _library(db, actor, project_id)
            return JSONResponse(row, headers={**NO_STORE, "ETag": tag, "X-Story-Role": row["role"]})
        if route in (_STORY, _PLACE, _EDITS) or (
            route == PROJECTS and fields is not None and fields.keys() != {"title"}
        ):
            if version < 8:
                raise catalog.CatalogError("Story storage unavailable")
            headers = {**NO_STORE}
            if version >= 16:
                headers["X-Story-Edits"] = "1"
            if route == _EDITS:
                if version < 16:
                    raise catalog.CatalogError("Edit receipts unavailable")
                if not match and not bases:
                    return error(428, "Open the project before editing.")
                if (match and bases) or any(flag and (flag != ["1"] or not bases) for flag in (recovery, title_merge)):
                    raise story_documents.StaleRevision
                try:
                    raw, tag, committed = story_documents.commit_edit(
                        db, actor, project_id, fields, bases or match, merge=bool(bases),
                        merge_titles=bool(title_merge),
                    )
                except story_documents.EditConflict as conflict:
                    # Read the exact snapshot we just verified, before releasing
                    # the transaction. This is a choice, never an edit receipt.
                    raw, tag = story_documents.open_story(db, actor, project_id)
                    role = roles.require(db, actor, project_id, "editTimeline")
                    if story_documents.crossed_title(db, project_id, bases[0], tag):
                        headers["X-Story-Title-ETag"] = tag
                    return Response(raw, status_code=412, media_type="application/json", headers={
                        **headers, "ETag": tag, "X-Story-Role": role, "X-Story-Conflict": conflict.kind,
                        "X-Story-Base": bases[0], "X-Story-Edit-Id": fields["editId"],
                    })
                if recovery:
                    proof = story_documents.committed_tag(
                        db, actor, project_id, fields, bases[0], raw, tag, committed, merge_titles=bool(title_merge),
                    )
                    if proof:
                        headers["X-Story-Committed-ETag"] = proof
                if bases:
                    headers["X-Story-Base"] = bases[0]
                    if story_documents.crossed_title(
                        db, project_id, bases[0], tag, unverified_after=None if recovery else committed,
                    ):
                        headers["X-Story-Title-ETag"] = tag
                headers.update({"X-Story-Edit-Id": fields["editId"], "X-Story-Edit-Revision": str(committed)})
            elif route == _PLACE:
                if fields != {}:
                    raise ValueError
                if not match and not bases:
                    return error(428, "Open the project before placing a take.")
                if match and bases:
                    raise story_documents.StaleRevision
                raw, tag, clip_id = story_documents.place_take(
                    db, actor, project_id, resource, bases or match, append=bool(bases),
                )
                if bases:
                    headers.update({"X-Story-Base": bases[0], "X-Story-Clip-Id": clip_id})
            elif fields is None:
                raw, tag = story_documents.open_story(db, actor, project_id)
                if version >= 16:
                    headers.update(_LIVE_HEADERS)
            else:
                if project_id is not None and not match:
                    return error(428, "Open the project before saving.")
                raw, tag = story_documents.save(
                    db, actor, fields, project_id, match[0] if len(match) == 1 else None, from_editor=True,
                )
            role = roles.require(db, actor, project_id, "readTimeline") if project_id is not None else "owner"
            return Response(raw, status_code=201 if project_id is None else 200, media_type="application/json",
                            headers={**headers, "ETag": tag, "X-Story-Role": role})
        if route in ("permissions", VOICE_PERMISSIONS):
            if version < 5:
                raise catalog.CatalogError("Individual permissions unavailable")
            if project_id is None:
                result = permission_api.voice_permissions(db, actor, fields)
            else:
                result = permission_api.project_permissions(db, actor, project_id, fields)
            return JSONResponse(result, headers=NO_STORE)
        if project_id is not None:
            if version < 4:
                raise catalog.CatalogError("Project access unavailable")
            result = project_access.command(db, actor, project_id, route, fields)
            return JSONResponse(result, headers=NO_STORE)
        if route == PROJECTS:
            if fields is None:
                return JSONResponse({"projects": _projects(db, actor)}, headers=NO_STORE)
            title = story_documents.title(fields["title"])
            project_id = records.create_project(db, actor, title)
            return JSONResponse({"id": project_id, "title": title, "role": "owner"}, status_code=201, headers=NO_STORE)
        if route == INVITE and fields is not None:
            return JSONResponse({"code": _issue(db, actor, fields)}, status_code=201, headers=NO_STORE)
        if route == ACCEPT and fields is not None and fields.keys() == {"code"}:
            return JSONResponse(invitations.redeem(db, fields["code"], actor_id=actor), headers=NO_STORE)
        raise ValueError("invalid request")


def _takes(request: Request, project: str, source: str | None) -> Response:
    path = configuration(request)
    if isinstance(path, Response):
        return path

    def lookup() -> Response | takes.Preview:
        with catalog.connect(path) as db:
            if db.execute("PRAGMA user_version").fetchone()[0] < 13:
                raise catalog.CatalogError("Private takes unavailable")
            identity = sessions.current_in(db, request.cookies.get(COOKIE))
            if not identity or request.headers.getlist("x-story-account") != [identity["id"]]:
                return error(401, "Sign in required")
            if request.headers.getlist("x-story-project") != [project]:
                raise PermissionError
            actor = identity["id"]
            query = request.query_params
            if source is None:
                before = query.getlist("before")
                if query and (set(query) != {"before"} or len(before) != 1):
                    raise ValueError
                result = takes.page(db, actor, project, before[0] if before else None)
                if result is not None:
                    return JSONResponse(result, headers=NO_STORE)
            else:
                if query:
                    raise ValueError
                preview = takes.preview(db, actor, project, source)
                if preview is not None:
                    return preview
            return error(404, "Unknown take")

    try:
        selected = lookup()
        if isinstance(selected, Response):
            return selected

        def recheck(mime: str) -> Response | None:
            # Copying a long recording can outlast sign-out, revocation or
            # placement. Recheck after copying, before releasing any bytes.
            current = lookup()
            if isinstance(current, Response):
                return current
            if current != selected:
                return error(404, "Unknown take")
            if mime != selected.mime:
                return error(422, "recording damaged")
            return None

        return media_access._verified_audio(selected.audio, recheck=recheck)
    except PermissionError:
        return error(403, "Action unavailable")
    except ValueError:
        return error(400, "Invalid request")
    except (sqlite3.Error, catalog.CatalogError, OSError):
        return error(503, "Private takes unavailable")


@router.get(_STORY + "/versions")
@router.post(_STORY + "/versions/{revision}/play")
async def read_version(request: Request, project_id: str) -> Response:
    async for chunk in request.stream():
        if chunk:
            return error(400, "Expected empty body")
    return await run_in_threadpool(version_api.history, request, project_id, request.path_params.get("revision"))


@router.post(_STORY + "/versions/{revision}/restore")
async def restore_version(request: Request, project_id: str, revision: str) -> Response:
    async for chunk in request.stream():
        if chunk:
            return error(400, "Expected empty body")
    result = await run_in_threadpool(version_api.restore, request, project_id, revision)
    if result.status_code == 200:
        result.headers.update(_LIVE_HEADERS)
        result.headers["X-Story-Edits"] = "1"
    return result


@router.post(_STORY + "/versions/{revision}/name")
async def name_version(request: Request, project_id: str, revision: str) -> Response:
    fields = await json_fields(request)
    if isinstance(fields, Response):
        return fields
    return await run_in_threadpool(version_api.history, request, project_id, revision, fields)


@router.post(_STORY + "/mix")
@router.post(_STORY + "/mix/preview")
async def render_mix(request: Request, project_id: str) -> Response:
    async for chunk in request.stream():
        if chunk:
            return error(400, "Expected empty body")
    preview = get_route_path(request.scope).endswith("/preview")
    return await run_in_threadpool(mix_api.render, request, project_id, preview=preview)


@router.get(_STORY + "/mix/listen")
@router.get(_STORY + "/mix/listen/status")
async def listen_mix(request: Request, project_id: str) -> Response:
    async for chunk in request.stream():
        if chunk:
            return error(400, "Expected empty body")
    metadata = get_route_path(request.scope).endswith("/status")
    return await run_in_threadpool(mix_api.listen, request, project_id, metadata=metadata)


@router.get(_STORY + "/mix/approval")
@router.post(_STORY + "/mix/approve")
@router.post(_STORY + "/mix/withdraw")
async def mix_approval(request: Request, project_id: str) -> Response:
    async for chunk in request.stream():
        if chunk:
            return error(400, "Expected empty body")
    withdraw = get_route_path(request.scope).endswith("/withdraw")
    return await run_in_threadpool(mix_api.approval, request, project_id, withdraw=withdraw)


@router.get(_STORY + "/download")
def download_project(request: Request, project_id: str) -> Response:
    return downloads.manifest(request, project_id)


@router.get(_STORY + "/takes")
def private_takes(request: Request, project_id: str) -> Response:
    return _takes(request, project_id, None)


@router.get(_STORY + "/takes/{audio_id}")
def preview_take(request: Request, project_id: str, audio_id: str) -> Response:
    return _takes(request, project_id, audio_id)


def _live_read(request: Request, project: str) -> Response:
    # A subscription cannot outlive a login or a grant. Recheck both on
    # every poll, in the very snapshot that supplies the new document.
    try:
        path = configuration(request)
        if isinstance(path, Response):
            return path
        with catalog.connect(path, read_only=True) as db:
            if db.execute("PRAGMA user_version").fetchone()[0] < 16:
                raise catalog.CatalogError("Live projects unavailable")
            identity = sessions.current_in(db, request.cookies.get(COOKIE))
            if not identity or request.headers.getlist("x-story-account") != [identity["id"]]:
                return error(401, "Sign in required")
            if request.headers.getlist("x-story-project") != [project]:
                raise PermissionError
            role = roles.require(db, identity["id"], project, "readTimeline")
            values = request.headers.getlist("x-story-since")
            if request.query_params or len(values) > 1:
                raise ValueError
            watch = request.headers.getlist("x-story-watch")
            if watch and (len(watch) != 1 or watch[0] not in ("owner", "editor", "viewer")):
                raise ValueError
            if not values and not watch:
                return error(428, "Open the project before following changes.")
            # A tab with a pending edit can follow access changes without
            # requesting a snapshot it cannot yet safely apply.
            snapshot = story_documents.changed_story(db, project, values[0]) if values else None
            headers = {**NO_STORE, "X-Story-Role": role, "X-Story-Live": "1"}
            if snapshot is None:
                return Response(status_code=204, headers=headers)
            raw, tag = snapshot
            return Response(raw, media_type="application/json", headers={
                **headers, "X-Story-Edits": "1", "X-Story-Activity": "1", "X-Story-Merge": "1",
                "X-Story-Append": "1", "X-Story-Watch": "1", "ETag": tag,
            })
    except PermissionError:
        return error(403, "Action unavailable")
    except story_documents.StaleRevision:
        return error(412, "Project changed. Reopen before following changes.")
    except ValueError:
        return error(400, "Invalid request")
    except (sqlite3.Error, catalog.CatalogError, OSError):
        return error(503, "Project catalog unavailable")


async def _disconnected(request: Request, delay: float) -> bool:
    # An instantaneous Request.is_disconnected() check can cancel the
    # gateway middleware before it delivers a queued disconnect. Listen
    # during the idle interval instead. GET has no body to keep.
    async def listen():
        while True:
            message = await request.receive()
            if message["type"] == "http.disconnect":
                return

    try:
        await asyncio.wait_for(listen(), delay)
    except asyncio.TimeoutError:
        return False
    return True


@router.get(_STORY + "/live")
async def project_live(request: Request, project_id: str) -> Response:
    deadline = monotonic() + LIVE_WAIT
    # Use the previous role only to wake immediately on changes between
    # polls. The catalog supplies both authority and the returned role.
    role = request.headers.get("x-story-watch")
    while True:
        reply = await run_in_threadpool(_live_read, request, project_id)
        remaining = deadline - monotonic()
        current = reply.headers.get("X-Story-Role")
        if reply.status_code != 204 or remaining <= 0 or (role and current != role):
            return reply
        role = current
        # Neither the SQLite transaction nor a worker thread spans this wait.
        if await _disconnected(request, min(remaining, LIVE_INTERVAL)):
            return reply


@router.post(_ACTIVITY)
async def project_activity(request: Request, project_id: str) -> Response:
    if request.headers.getlist("x-story-project") != [project_id]:
        return error(403, "Action unavailable")
    if request.scope["query_string"]:
        return error(400, "Invalid request")
    return await _serve(request, _ACTIVITY, project_id)


@router.post(_EDITS)
async def project_edit(request: Request, project_id: str) -> Response:
    if request.headers.getlist("x-story-project") != [project_id]:
        return error(403, "Action unavailable")
    if request.query_params:
        return error(400, "Invalid request")
    return await _serve(request, _EDITS, project_id)


@router.post(_PLACE)
async def place_take(request: Request, project_id: str, audio_id: str) -> Response:
    if request.headers.getlist("x-story-project") != [project_id]:
        return error(403, "Action unavailable")
    if request.query_params:
        return error(400, "Invalid request")
    return await _serve(request, _PLACE, project_id, audio_id)


@router.get(_DRAFTS)
@router.put(_DRAFTS)
async def project_drafts(request: Request, project_id: str, kind: str) -> Response:
    return await _serve(request, _DRAFTS, project_id, kind)


@router.get(_STORY)
@router.put(_STORY)
async def project_document(request: Request, project_id: str) -> Response:
    return await _serve(request, _STORY, project_id)


@router.post(_STORY + "/purge")
@router.post(_STORY + "/lifecycle")
async def change_lifecycle(request: Request, project_id: str) -> Response:
    if request.headers.getlist("x-story-project") != [project_id]:
        return error(403, "Action unavailable")
    if request.scope["query_string"] or "range" in request.headers:
        return error(400, "Invalid request")
    return await _serve(request, get_route_path(request.scope).rsplit("/", 1)[-1], project_id)


@router.post(_STORY + "/copy")
@router.post(_STORY + "/title")
@router.get(_STORY + "/permissions")
@router.post(_STORY + "/permissions")
@router.get(_STORY + "/access")
@router.get(_STORY + "/tracks")
@router.post(_STORY + "/tracks")
@router.get(_STORY + "/members")
@router.post(_STORY + "/members")
async def project_resource(request: Request, project_id: str) -> Response:
    resource = request.scope["path"].rsplit("/", 1)[-1]
    return await _serve(request, resource, project_id)


@router.get(VOICE_PERMISSIONS)
@router.post(VOICE_PERMISSIONS)
@router.get(PROJECTS)
@router.post(PROJECTS)
@router.post(INVITE)
@router.post(ACCEPT)
async def project_command(request: Request) -> Response:
    # Use the same path as gateway_auth. A mounted invitation otherwise
    # passes routing and then fails dispatch with an invalid-request error.
    route = get_route_path(request.scope)
    if route == PROJECTS and request.method == "GET" and request.query_params.getlist("view") == ["library"]:
        route = "library"
    return await _serve(request, route, None)


async def _document_body(request: Request) -> dict | Response:
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        return error(415, "Expected a JSON object")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > story_format.MAX_BYTES:
            return error(413, "Project too large")
        body.extend(chunk)
    # Parse before reserving the SQLite writer. Invitations and credentials
    # keep their smaller, string-only payload limit.
    return await run_in_threadpool(story_format.loads, bytes(body))


async def _serve(request: Request, route: str, project_id: str | None, resource: str | None = None) -> Response:
    path = configuration(request)
    if isinstance(path, Response):
        return path
    try:
        fields = None
        if request.method in ("POST", "PUT"):
            reader = _document_body if route in (PROJECTS, _STORY, _DRAFTS, _EDITS) else json_fields
            try:
                fields = await reader(request)
            except ClientDisconnect:
                if route != _ACTIVITY:
                    raise
                # A closing tab can abandon its final presence update mid-body.
                # Let the existing visit expire without dispatching a partial update.
                return error(400, "Incomplete activity update")
            if isinstance(fields, Response):
                return fields

        def dispatch() -> Response:
            result = _command(
                path, route, project_id, fields, request.cookies.get(COOKIE),
                request.headers.getlist("x-story-account"), request.headers.getlist("if-match"), resource,
                request.headers.getlist("x-story-base"), request.headers.getlist("x-story-recover"),
                request.headers.getlist("x-story-title-merge"),
            )
            # Only after COMMIT. Readers can still announce a drag under the
            # old role until then, and a failed write must leave visits alone.
            if route == "members" and fields and result.status_code == 200 and fields["role"] != fields["previousRole"]:
                activity.forget(path, project_id, fields["accountId"])
            if route == "lifecycle" and result.status_code == 200 and fields["action"] == "trash":
                activity.forget(path, project_id, None)
            return result

        return await run_in_threadpool(dispatch)
    except drafts.ConflictError:
        return error(409, "Draft unavailable. Refresh before trying again.")
    except story_documents.StaleRevision:
        return error(412, "Project changed. Reopen before saving.")
    except (roles.ConflictError, lifecycle.Conflict):
        return error(409, "Project changed. Refresh before trying again.")
    except (PermissionError, sqlite3.IntegrityError):
        return error(403, "Action unavailable")
    except ValueError:
        return error(400, "Invalid request")
    except (sqlite3.Error, catalog.CatalogError, OSError):
        return error(503, "Project catalog unavailable")
