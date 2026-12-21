"""Catalog metadata and one-use invitations, accessible only through the gateway."""
from __future__ import annotations

import sqlite3
from pathlib import Path

from fastapi import APIRouter, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from starlette.routing import get_route_path

from . import catalog, invitations, permission_api, project_access, records, roles, sessions
from .session_api import COOKIE, NO_STORE, configuration, error, json_fields

router = APIRouter()
PROJECTS = "/v1/projects"
VOICE_PERMISSIONS = "/v1/voice-permissions"
INVITE = "/v1/invitations"
ACCEPT = INVITE + "/accept"
_STORY = PROJECTS + "/{project_id}"


def handles(path: str) -> bool:
    # Keep unrelated and nested service paths behind the legacy key.
    return any(route.path_regex.fullmatch(path) for route in router.routes)


def _projects(db: sqlite3.Connection, actor: str) -> list[dict]:
    rows = db.execute(
        "SELECT p.id, p.title, CASE WHEN p.owner_id = ? THEN 'owner' ELSE m.role END AS role "
        "FROM projects p LEFT JOIN memberships m ON m.project_id = p.id AND m.account_id = ? "
        "WHERE p.owner_id = ? OR m.account_id IS NOT NULL ORDER BY p.title COLLATE NOCASE, p.id",
        (actor, actor, actor),
    )
    return [dict(row) for row in rows]


def _issue(db: sqlite3.Connection, actor: str, fields: dict[str, str]) -> str:
    if fields.keys() == {"login", "kind"} and fields["kind"] == "full":
        return invitations.issue(db, actor, fields["login"])
    if fields.keys() == {"login", "kind", "projectId", "role"} and fields["kind"] == "project":
        return invitations.issue(db, actor, fields["login"], project_id=fields["projectId"], role=fields["role"])
    raise ValueError("invalid invitation")


def _command(
    path: Path, route: str, project_id: str | None, fields: dict[str, str] | None, token: str | None, expected: list[str],
) -> Response:
    with catalog.connect(path) as db:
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
        if not identity or (expected and expected != [identity["id"]]):
            return error(401, "Sign in required")
        actor = identity["id"]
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
            title = fields.get("title", "").strip()
            if fields.keys() != {"title"} or len(title) > 160 or "\x00" in title:
                raise ValueError("invalid title")
            project_id = records.create_project(db, actor, title)
            return JSONResponse({"id": project_id, "title": title, "role": "owner"}, status_code=201, headers=NO_STORE)
        if route == INVITE and fields is not None:
            return JSONResponse({"code": _issue(db, actor, fields)}, status_code=201, headers=NO_STORE)
        if route == ACCEPT and fields is not None and fields.keys() == {"code"}:
            return JSONResponse(invitations.redeem(db, fields["code"], actor_id=actor), headers=NO_STORE)
        raise ValueError("invalid request")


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
    return await _serve(request, get_route_path(request.scope), None)


async def _serve(request: Request, route: str, project_id: str | None) -> Response:
    path = configuration(request)
    if isinstance(path, Response):
        return path
    fields = None
    if request.method == "POST":
        fields = await json_fields(request)
        if isinstance(fields, Response):
            return fields
    try:
        return await run_in_threadpool(
            _command, path, route, project_id, fields, request.cookies.get(COOKIE),
            request.headers.getlist("x-story-account"),
        )
    except roles.ConflictError:
        return error(409, "Project changed. Refresh before trying again.")
    except (PermissionError, sqlite3.IntegrityError):
        return error(403, "Action unavailable")
    except ValueError:
        return error(400, "Invalid request")
    except (sqlite3.Error, catalog.CatalogError, OSError):
        return error(503, "Project catalog unavailable")
