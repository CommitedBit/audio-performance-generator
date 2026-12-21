"""Optional browser identity endpoint. Never forward browser credentials upstream."""
from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import APIRouter, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from . import catalog, sessions

router = APIRouter()
PATH = "/v1/session"
COOKIE = "__Host-story"
NO_STORE = {"Cache-Control": "no-store"}


def error(status: int, detail: str) -> Response:
    return JSONResponse({"detail": detail}, status_code=status, headers=NO_STORE)


def _valid_origin(origin: str) -> bool:
    try:
        url = urlsplit(origin)
        return bool(url.hostname and url.scheme == "https" and url.username is None
                    and url.port != 0 and origin == f"https://{url.netloc}")
    except ValueError:
        return False


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Ambiguous credentials")
    return fields


async def json_fields(request: Request) -> dict[str, str] | Response:
    # FastAPI's default validation errors can reflect invalid fields, including
    # submitted passwords. Bound and parse the body without echoing any input.
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        return error(415, "Expected a JSON object")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 4096:
            return error(413, "Request too large")
        body.extend(chunk)
    try:
        fields = json.loads(body.decode("utf-8"), object_pairs_hook=_unique_fields)
    except (ValueError, RecursionError):
        fields = None
    if not isinstance(fields, dict) or not all(
        isinstance(value, str) for value in fields.values()
    ):
        return error(400, "Expected string fields")
    return fields


async def _login(request: Request, path: Path, previous: str | None) -> Response:
    fields = await json_fields(request)
    if isinstance(fields, Response):
        return fields
    if fields.keys() != {"login", "password"}:
        return error(400, "Expected login and password")
    try:
        token, identity = await run_in_threadpool(
            sessions.sign_in, path, fields["login"], fields["password"], previous
        )
    except PermissionError:
        return error(401, "Invalid login or password")
    response = JSONResponse(identity, headers=NO_STORE)
    response.set_cookie(COOKIE, token, max_age=sessions.TTL_SECONDS, path="/",
                        secure=True, httponly=True, samesite="strict")
    return response


def configured_catalog() -> Path | Response:
    location = os.getenv("STORY_CATALOG")
    origin = os.getenv("STORY_ORIGIN", "")
    if not location or not origin:
        return error(404, "Account sessions are disabled")
    path = Path(location)
    if not path.is_absolute() or not _valid_origin(origin):
        return error(503, "Account configuration unavailable")

    return path


def configuration(request: Request) -> Path | Response:
    path = configured_catalog()
    if isinstance(path, Response):
        return path
    # The proxy may terminate TLS. Compare against the configured public origin,
    # never a Host or forwarded header supplied by a client.
    origins = request.headers.getlist("origin")
    if (request.method != "GET" or origins) and origins != [os.getenv("STORY_ORIGIN")]:
        return error(403, "Origin not allowed")
    if not path.is_file():
        return error(503, "Account catalog unavailable")
    return path


@router.get(PATH)
@router.post(PATH)
@router.delete(PATH)
async def session(request: Request) -> Response:
    path = configuration(request)
    if isinstance(path, Response):
        # A 404 here tells the browser it may use a saved legacy service key.
        if path.status_code == 404 and ("STORY_CATALOG" in os.environ or "STORY_ORIGIN" in os.environ):
            return error(503, "Account configuration unavailable")
        return path
    token = request.cookies.get(COOKIE)
    try:
        if request.method == "POST":
            return await _login(request, path, token)
        if request.method == "DELETE":
            await run_in_threadpool(sessions.sign_out, path, token)
            response = Response(status_code=204, headers=NO_STORE)
            response.delete_cookie(COOKIE, path="/", secure=True, httponly=True, samesite="strict")
            return response
        identity = await run_in_threadpool(sessions.current, path, token)
        if identity is None:
            return error(401, "Sign in required")
        return JSONResponse(identity, headers=NO_STORE)
    except (sqlite3.Error, catalog.CatalogError, OSError):
        return error(503, "Account catalog unavailable")
