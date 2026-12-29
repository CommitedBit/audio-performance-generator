"""Recording access shared by the gateway and standalone model service."""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import sqlite3
import tempfile
import time
from collections.abc import Callable
from contextlib import ExitStack, nullcontext
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID, uuid4

from fastapi import Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse
from starlette.datastructures import MutableHeaders
from starlette.routing import get_route_path

from . import catalog, downloads, grants, records, roles, session_api, sessions, storage, story_audio
from .auth import api_key_middleware
from .config import get_settings
from .session_api import error

_PREFIX = "/_story"
_MEDIA = re.compile(r"/v1/(audio|voices|jobs|models|storage)(?:/|$)")
_FAILURES = (catalog.CatalogError, sqlite3.Error, OSError)


@dataclass(frozen=True)
class Actor:
    path: Path
    account_id: str
    project_id: str | None


_actor: ContextVar[Actor | None] = ContextVar("actor", default=None)
_session: ContextVar[bytes | None] = ContextVar("session_digest", default=None)
_job_scope: ContextVar[tuple[str, str | None]] = ContextVar("job_scope", default=("", None))


def job_scope() -> tuple[str, str | None]:
    """The gateway's routing key and the caller's project request ID."""
    return _job_scope.get()


def _job_request(request: Request, internal: bool) -> str:
    keys = request.headers.getlist("x-story-request")
    if not keys and not internal:
        # Existing clients can use the returned ID to repeat a known submission.
        # To survive a lost first reply the caller must supply the ID up front.
        return str(uuid4())
    if len(keys) != 1 or len(keys[0]) != 36 or str(UUID(keys[0])) != keys[0].lower():
        raise ValueError
    return keys[0].lower()


def current() -> Actor | None:
    return _actor.get()


def _enabled() -> bool:
    # A half-configured install must never fall back to public media.
    return "STORY_CATALOG" in os.environ or "STORY_ORIGIN" in os.environ


def shared_native_service() -> bool:
    return "STORY_NATIVE_ROOT" in os.environ and _enabled()


def _require_schema(db: sqlite3.Connection) -> None:
    if db.execute("PRAGMA user_version").fetchone()[0] < 6:
        raise catalog.CatalogError("Upgrade recording access first")


def _full(db: sqlite3.Connection, actor: Actor) -> None:
    if not db.execute("SELECT 1 FROM accounts WHERE id=? AND kind='full'", (actor.account_id,)).fetchone():
        raise PermissionError


def _generate(db: sqlite3.Connection, actor: Actor) -> None:
    if actor.project_id is None:
        _full(db, actor)
    else:
        roles.require(db, actor.account_id, actor.project_id, "generate")


@dataclass(frozen=True)
class VoiceBinding:
    actor: Actor
    media_id: str
    owner_id: str
    source_id: str


def authorize_generation(
    actor: Actor, voice_id: str | None, provider_id: str, *, local_speech: bool = False,
) -> VoiceBinding | None:
    with catalog.connect(actor.path) as db:
        _require_schema(db)
        _generate(db, actor)
        if not voice_id or voice_id == "default" or (
            provider_id == "stub-voice" and voice_id in ("stub-a", "stub-b")
        ):
            return None
        if not local_speech or provider_id != "chatterbox":
            raise PermissionError

        # New project clients name catalog IDs. Older clients name the file's
        # storage ID. Never try the other namespace if the requested one fails.
        if voice_id.startswith("clone:"):
            key = voice_id.removeprefix("clone:")
            if actor.project_id is None or not re.fullmatch(r"[0-9a-f]{32}", key):
                raise PermissionError
            column = "id"
        else:
            column, key = "source_id", voice_id
        row = db.execute(
            f"SELECT id, owner_id, source_id FROM media WHERE kind='voice' AND {column}=?", (key,)
        ).fetchone()
        # Chatterbox treats a missing ID and 'default' as its built-in voice.
        if not row or not row["source_id"] or row["source_id"] == "default":
            raise PermissionError
        if actor.project_id is not None:
            grants.require(db, actor.account_id, actor.project_id, "voice", voice_id=row["id"])
        elif row["owner_id"] != actor.account_id:
            raise PermissionError
        return VoiceBinding(actor, row["id"], row["owner_id"], row["source_id"])


def check_output_scope(actor: Actor) -> None:
    # A model can finish long after the Owner has removed the story.
    # Skip writing those bytes. Registration still checks again at commit.
    if actor.project_id is not None:
        with catalog.connect(actor.path, read_only=True) as db:
            if records.deleted(db, actor.project_id):
                raise PermissionError("Project unavailable")


def record_audio(actor: Actor, source_id: str) -> None:
    # A completed job never attaches itself to the timeline. Keep its original
    # scope even when the requester was removed while the model was running.
    with catalog.connect(actor.path) as db:
        _require_schema(db)
        if actor.project_id is not None and records.deleted(db, actor.project_id):
            raise PermissionError("Project unavailable")
        media = records.register_media(db, actor.account_id, "audio", source_id)
        # Legacy registration is idempotent. It must never give a retired
        # source a fresh scope, even in a copy that can already play it.
        retired = catalog.installed_table(db, 20, "retired_takes")
        if retired and db.execute(f"SELECT 1 FROM {retired} WHERE media_id=?", (media,)).fetchone():
            raise PermissionError("Recording unavailable")
        if actor.project_id is not None:
            db.execute("INSERT INTO private_takes VALUES (?, ?)", (media, actor.project_id))


class _Recording(FileResponse):
    cleanup: ExitStack | None = None

    async def __call__(self, scope, receive, send):
        # Starlette replaces FileResponse entirely on malformed and unsatisfiable
        # ranges. Apply the policy to the final headers, including 400 and 416.
        async def private_send(message):
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["Cache-Control"] = "no-store"
                headers["X-Content-Type-Options"] = "nosniff"
            await send(message)

        with self.cleanup or nullcontext():
            await super().__call__(scope, receive, private_send)


def _verified_audio(
    attachment: story_audio.Attachment, *, download: bool = False, recheck: Callable[[str], Response | None] | None = None,
) -> Response:
    # FileResponse reopens its path. Serve ranges from the verified bytes even
    # if the source changes after inspection. Keep the owner-only copy private
    # until delivery finishes or the client disconnects.
    with ExitStack() as cleanup:
        snapshot = cleanup.enter_context(
            tempfile.NamedTemporaryFile(dir=get_settings().data_dir, prefix=".play-", mode="wb")
        )
        try:
            suffix, digest = attachment.verify(snapshot)
        except FileNotFoundError:
            return error(404, "unknown audio id")
        except ValueError:
            return error(422, "recording damaged")
        snapshot.flush()
        mime = "audio/wav" if suffix == ".wav" else "audio/mpeg"
        if recheck is not None:
            denied = recheck(mime)
            if denied is not None:
                return denied
        headers = {"ETag": f'"{digest}"'}
        if attachment.pin or download:
            headers["X-Story-Audio-SHA256"] = digest
        response = _Recording(snapshot.name, media_type=mime, headers=headers)
        response.cleanup = cleanup.pop_all()
        return response


def _audio(
    db: sqlite3.Connection, actor: Actor, source: str, download: list[str] | None = None,
) -> Response | story_audio.Attachment:
    if download:
        if not actor.project_id:
            raise PermissionError
        downloads.require(db, actor.account_id, actor.project_id)
        if not downloads.current(db, actor.project_id, download):
            return error(412, "Project changed")
    args = (source, actor.account_id)
    if actor.project_id is None:
        row = db.execute(
            "SELECT 1 FROM media m WHERE m.kind='audio' AND m.source_id=? AND m.owner_id=? "
            f"AND {story_audio.personal_audio(db)}", args,
        ).fetchone()
    else:
        role = roles.require(db, actor.account_id, actor.project_id, "readTimeline")
        row = db.execute(
            "SELECT m.id FROM media m WHERE m.kind='audio' AND m.source_id=? AND ("
            "(m.owner_id=? AND ? AND EXISTS (SELECT 1 FROM private_takes t WHERE t.media_id=m.id "
            "AND t.project_id=?)) OR EXISTS (SELECT 1 FROM project_audio p WHERE p.media_id=m.id "
            "AND p.project_id=?))", (*args, role in ("owner", "editor"), actor.project_id, actor.project_id),
        ).fetchone()
    if row and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", source):
        if actor.project_id is not None:
            try:
                saved = story_audio.attachment(db, actor.project_id, source, row[0])
            except ValueError:
                return error(422, "recording damaged")
            if saved is not None:
                return saved
        if download:
            # A personal take can be playable but absent from this timeline.
            return error(404, "unknown audio id")
        # Legacy metadata includes private prompts and is not a trusted MIME source.
        for suffix, mime in ((".wav", "audio/wav"), (".mp3", "audio/mpeg")):
            path = get_settings().audio_dir / (source + suffix)
            if not path.is_symlink() and path.is_file():
                return _Recording(path, media_type=mime)
    return error(404, "unknown audio id")


def _voices(db: sqlite3.Connection, actor: Actor) -> Response:
    voices = []
    for (source,) in db.execute("SELECT source_id FROM media WHERE kind='voice' AND owner_id=? ORDER BY source_id",
                                (actor.account_id,)):
        path = get_settings().voices_dir / (source + ".json")
        if path.is_symlink():
            continue
        try:
            item = json.loads(path.read_bytes())
        except (OSError, ValueError):
            continue
        if isinstance(item, dict) and item.get("id") == source and isinstance(item.get("name"), str):
            voices.append({key: item[key] for key in ("id", "name", "bytes", "created_at", "suffix") if key in item})
    return JSONResponse({"voices": voices})


async def save_voice(data: bytes, name: str, suffix: str) -> dict:
    def save():
        actor = current()
        item = storage.save_voice_reference(data, name, suffix=suffix)
        if actor:
            with catalog.connect(actor.path) as db:
                _require_schema(db)
                _full(db, actor)
                records.register_media(db, actor.account_id, "voice", item["id"])
        return item

    return await run_in_threadpool(save)


def public_models(payload: dict) -> dict:
    # Shared discovery is cached across accounts. Keep personal references
    # and remote voice libraries out of it, including on the model service.
    if not _enabled():
        return payload
    providers = []
    for original in payload["providers"]:
        # Do not mutate the shared registry cache. Execution receipts can
        # identify the previous request's duration, timing and model activity.
        p = original.copy()
        p.pop("execution", None)
        p["voices"] = [v for v in p.get("voices", []) if not v.get("cloned") and not p.get("remote")]
        providers.append(p)
    return {**payload, "providers": providers}


def _issue(path: Path, method: str, route: str) -> str:
    token = secrets.token_urlsafe(32)
    digest = hashlib.sha256(token.encode()).digest()
    actor = current()
    now = int(time.time())
    with catalog.connect(path) as db:
        _require_schema(db)
        db.execute("DELETE FROM media_relays WHERE expires_at<=?", (now,))
        db.execute("INSERT INTO media_relays VALUES (?, ?, ?, ?, ?, ?)",
                   (digest, method, route, now + 30, _session.get(), actor.project_id if actor else None))
    return token


def _bound_route(route: str, service: str, request_id: str | None) -> str:
    # A one-use relay must not be reusable for a different job or service.
    return json.dumps([route, service, request_id]) if service or request_id else route


async def upstream_request(route: str, method: str = "GET", *, service: str = "") -> tuple[str, dict]:
    """Forward only a one-use reference. Older workers won't route this prefix."""
    if not _enabled():
        return route, {}
    path = session_api.configured_catalog()
    if isinstance(path, Response):
        raise catalog.CatalogError("Account configuration unavailable")
    actor = current()
    headers = {}
    bound = route
    if service and actor and actor.project_id and (route.startswith("/v1/jobs") or method == "POST"):
        headers["X-Story-Service"] = service
        request_id = job_scope()[1] if method == "POST" else None
        if request_id:
            headers["X-Story-Request"] = request_id
        bound = _bound_route(route, service, request_id)
    headers["X-Story-Relay"] = await run_in_threadpool(_issue, path, method, bound)
    return _PREFIX + route, headers


def _redeem(db: sqlite3.Connection, request: Request, path: Path) -> tuple[Actor, bytes] | Response | None:
    values = request.headers.getlist("x-story-relay")
    if len(values) != 1 or not re.fullmatch(r"[A-Za-z0-9_-]{43}", values[0]):
        return error(401, "Invalid relay")
    digest = hashlib.sha256(values[0].encode()).digest()
    query = request.scope["query_string"].decode("latin-1")
    route = get_route_path(request.scope) + ("?" + query if query else "")
    for key in ("x-story-service", "x-story-request"):
        if len(request.headers.getlist(key)) > 1:
            return error(401, "Invalid relay")
    route = _bound_route(route, request.headers.get("x-story-service", ""), request.headers.get("x-story-request"))
    now = int(time.time())
    row = db.execute(
        "SELECT r.session_digest, s.account_id, r.project_id FROM media_relays r "
        "LEFT JOIN sessions s ON s.digest=r.session_digest AND s.expires_at>? "
        "WHERE r.digest=? AND r.method=? AND r.route=? AND r.expires_at>?",
        (now, digest, request.method, route, now),
    ).fetchone()
    if not row:
        return error(401, "Invalid relay")
    db.execute("DELETE FROM media_relays WHERE digest=?", (digest,))
    if row["session_digest"] is None:
        # The schema permits anonymous discovery only, for liveness probes.
        return None
    if not row["account_id"]:
        return error(401, "Sign in required")
    return Actor(path, row["account_id"], row["project_id"]), row["session_digest"]


def _active(db: sqlite3.Connection, actor: Actor, digest: bytes) -> bool:
    return db.execute(
        "SELECT 1 FROM sessions WHERE digest=? AND account_id=? AND expires_at>?",
        (digest, actor.account_id, int(time.time())),
    ).fetchone() is not None


def _job_visible(actor: Actor, digest: bytes) -> bool:
    with catalog.connect(actor.path, read_only=True) as db:
        _require_schema(db)
        if not _active(db, actor, digest):
            return False
        _generate(db, actor)
        return True


def _check(request: Request, path: Path, internal: bool) -> tuple[Actor, bytes] | Response | None:
    route = get_route_path(request.scope)
    download = request.headers.getlist("x-story-download")
    with catalog.connect(path, read_only=bool(download)) as db:
        _require_schema(db)
        if internal:
            relay = _redeem(db, request, path)
            if not isinstance(relay, tuple):
                return relay
            actor, digest = relay
        else:
            cookie = request.cookies.get(session_api.COOKIE)
            identity = sessions.current_in(db, cookie)
            if not identity or request.headers.getlist("x-story-account") not in ([], [identity["id"]]):
                return error(401, "Sign in required")
            if download and not request.headers.getlist("x-story-account"):
                return error(401, "Sign in required")
            scope = request.headers.getlist("x-story-project")
            if len(scope) > 1:
                return error(403, "Invalid project")
            actor = Actor(path, identity["id"], scope[0] if scope else None)
            digest = hashlib.sha256(cookie.encode()).digest()
        # Return denials inside the transaction so a consumed relay stays
        # spent even when the requester just lost their membership.
        try:
            if download:
                if request.query_params or "range" in request.headers:
                    return error(400, "Expected a complete download")
                result = _audio(db, actor, route.removeprefix("/v1/audio/"), download)
            else:
                result = _access(db, actor, route, request.method)
        except PermissionError:
            return error(403, "Access denied")

    if not isinstance(result, story_audio.Attachment):
        return (result, digest) if isinstance(result, Actor) else result

    def recheck(mime: str) -> Response | None:
        # The copy can outlast a session, role or recording link. Check
        # the original session even when its one-use relay is already spent.
        with catalog.connect(path, read_only=True) as current:
            _require_schema(current)
            if not _active(current, actor, digest):
                return error(401, "Sign in required")
            try:
                latest = _audio(current, actor, result.source, download)
                if download and isinstance(latest, Response):
                    return latest
                if latest != result:
                    return error(404, "unknown audio id")
            except PermissionError:
                return error(403, "Access denied")
        return None

    # Never hold a catalog transaction while copying a large recording.
    return _verified_audio(result, download=bool(download), recheck=recheck)


def _access(
    db: sqlite3.Connection, actor: Actor, route: str, method: str,
) -> Actor | Response | story_audio.Attachment:
    if route.startswith("/v1/audio/") and method == "GET":
        return _audio(db, actor, route.removeprefix("/v1/audio/"))
    if route.startswith("/v1/storage") or (method == "DELETE" and not route.startswith("/v1/jobs/")):
        return error(403, "Operation unavailable")
    if route.startswith("/v1/voices"):
        if method == "GET" and route == "/v1/voices":
            return _voices(db, actor)
        if method == "POST":
            _full(db, actor)
    if route.startswith("/v1/audio/") or (route.startswith("/v1/jobs") and actor.project_id is not None):
        _generate(db, actor)
    return actor


async def middleware(request: Request, call_next, *, upstream: bool) -> Response:
    route = get_route_path(request.scope)
    # Standalone installs also need a reliable startup probe, even when
    # the service expects a key. Sign-in itself stays on the gateway.
    if upstream and route == session_api.PATH and request.method == "GET":
        return await session_api.session(request)
    internal = upstream and route.startswith(_PREFIX + "/")
    if internal:
        route = route.removeprefix(_PREFIX)
    # Native speech has no cloning path. Reject before multipart parsing
    # can spool a private sample to disk, even on a standalone service.
    if "STORY_NATIVE_ROOT" in os.environ and route == "/v1/voices" and request.method == "POST":
        return error(403, "Access denied")
    if "x-story-download" in request.headers and (
        internal or not _enabled() or request.method != "GET" or not route.startswith("/v1/audio/")
    ):
        return error(403, "Download unavailable")
    if not _enabled() or not _MEDIA.match(route) or request.method == "OPTIONS":
        return await api_key_middleware(request, call_next)
    path = session_api.configured_catalog() if internal else session_api.configuration(request)
    if isinstance(path, Response):
        return error(503, "Account configuration unavailable") if path.status_code == 404 else path
    if internal:
        routed = request.scope.get("root_path", "") + route
        request.scope.update(path=routed, raw_path=routed.encode())
    try:
        access = await run_in_threadpool(_check, request, path, internal)
        if isinstance(access, Response):
            response = access
        else:
            actor, digest = access or (None, None)
            service = request.headers.get("x-story-service", "") if internal else ""
            request_id = None
            if (actor and actor.project_id and request.method == "POST"
                    and route in ("/v1/audio/speech", "/v1/audio/music", "/v1/audio/sfx")):
                try:
                    request_id = _job_request(request, internal)
                except ValueError:
                    return error(400, "Expected a single request UUID")
            job_token = _job_scope.set((service, request_id))
            actor_token = _actor.set(actor)
            session_token = _session.set(digest if not internal else None)
            try:
                response = await call_next(request)
                # A worker reply may arrive after demotion or sign-out.
                # Hide private results without cancelling accepted work.
                if response.status_code < 300:
                    if actor and actor.project_id and (request_id or route.startswith("/v1/jobs")):
                        if not await run_in_threadpool(_job_visible, actor, digest):
                            return error(401, "Sign in required")
                    elif not internal and request.method == "POST":
                        cookie = request.cookies.get(session_api.COOKIE)
                        if not await run_in_threadpool(sessions.current, path, cookie):
                            return error(401, "Sign in required")
            finally:
                _job_scope.reset(job_token)
                _session.reset(session_token)
                _actor.reset(actor_token)
    except PermissionError:
        return error(403, "Access denied")
    except _FAILURES:
        return error(503, "Recording access unavailable")
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response
