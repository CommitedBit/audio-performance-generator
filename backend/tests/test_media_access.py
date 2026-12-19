"""Account media reads must prove both identity and recording access on each request."""
from __future__ import annotations

import hashlib
import secrets
import sqlite3
import time

import pytest
from fastapi.testclient import TestClient

from app import catalog, gateway, main, records, storage
from app.config import get_settings

ORIGIN = "https://story.test"


@pytest.fixture
def library(tmp_path, monkeypatch):
    path = tmp_path / "media.db"
    monkeypatch.setenv("STORY_ORIGIN", ORIGIN)
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("API_KEY", "service")
    catalog.migrate(path)
    accounts, headers = {}, {}
    with catalog.connect(path) as db:
        for name in ("owner", "viewer", "editor", "listener"):
            uid = accounts[name] = records.create_account(db, name)
            db.execute("INSERT INTO credentials VALUES (?, ?, ?, ?, 0)", (uid, name, b"", b""))
            token = secrets.token_urlsafe(32)
            db.execute("INSERT INTO sessions VALUES (?, ?, ?)",
                       (hashlib.sha256(token.encode()).digest(), uid, int(time.time()) + 300))
            headers[name] = {"Cookie": f"__Host-story={token}", "X-Story-Account": uid, "Origin": ORIGIN}
        project = records.create_project(db, accounts["owner"], "Test")
        for role in ("viewer", "editor", "listener"):
            db.execute("INSERT INTO memberships VALUES (?, ?, ?)", (project, accounts[role], role))
        source = storage.save_audio(b"012345", meta={"mime": "text/html"})
        media = records.register_media(db, accounts["owner"], "audio", source)
    return path, headers, project, source, media


@pytest.mark.parametrize("app", [main.app, gateway.app])
def test_private_range_and_project_reads(library, app):
    path, auth, pid, source, media = library
    url = "/v1/audio/" + source
    scope = {"X-Story-Project": pid}
    with TestClient(app, base_url=ORIGIN) as c:
        assert c.get(url, headers={"X-API-Key": "service"}).status_code == 401
        reply = c.get(url, headers=auth["owner"] | {"Range": "bytes=1-3"})
        assert reply.status_code == 206 and reply.content == b"123"
        assert reply.headers["cache-control"] == "no-store" and reply.headers["content-type"] == "audio/wav"
        for interval, status in (("bytes=99-", 416), ("bytes=oops", 400)):
            invalid = c.get(url, headers=auth["owner"] | {"Range": interval})
            assert invalid.status_code == status and invalid.headers.get("cache-control") == "no-store"
            assert invalid.headers.get("x-content-type-options") == "nosniff"
        assert c.get(url, headers=auth["viewer"]).status_code == 404
        assert c.get(url, headers=auth["viewer"] | scope).status_code == 404
        with catalog.connect(path) as db:
            db.execute("INSERT INTO project_audio VALUES (?, ?)", (pid, media))
        assert c.get(url, headers=auth["viewer"] | scope).content == b"012345"
        assert c.get(url, headers=auth["listener"] | scope).status_code == 403
        with catalog.connect(path) as db:
            db.execute("DELETE FROM memberships WHERE role = 'viewer'")
        assert c.get(url, headers=auth["viewer"] | scope | {"Range": "bytes=0-1"}).status_code == 403
        assert c.delete(url, headers=auth["owner"]).status_code == 403
        folder = get_settings().audio_dir
        (folder / (source + ".wav")).unlink()
        (folder / (source + ".wav")).symlink_to(folder / (source + ".json"))
        assert c.get(url, headers=auth["owner"]).status_code == 404


def test_private_voice_upload_and_service_discovery(library, monkeypatch):
    path, auth, _, _, _ = library
    monkeypatch.setattr(gateway, "UPSTREAMS", {})
    providers = [{"id": "local", "available": True, "capability": "voice",
                  "voices": [{"id": "default"}, {"id": "secret", "cloned": True}]}]
    monkeypatch.setattr(gateway, "_CACHE", (time.monotonic(), (providers, {}, [])))
    with TestClient(gateway.app, base_url=ORIGIN) as c:
        result = c.post("/v1/voices", headers=auth["owner"], files={"file": ("sample.wav", b"data")})
        assert result.status_code == 200
        sid = result.json()["id"]
        with catalog.connect(path) as db:
            assert db.execute("SELECT owner_id FROM media WHERE source_id=?", (sid,)).fetchone()[0] == auth["owner"]["X-Story-Account"]
        assert sid in c.get("/v1/voices", headers=auth["owner"]).text
        assert sid not in c.get("/v1/voices", headers=auth["editor"]).text
        assert c.delete("/v1/voices/" + sid, headers=auth["owner"]).status_code == 403
        assert c.get("/v1/storage", headers=auth["owner"]).status_code == 403
        assert c.get("/v1/models", headers=auth["editor"]).json()["providers"][0]["voices"] == [{"id": "default"}]
        assert len(providers[0]["voices"]) == 2


def test_upgrade_required_even_with_old_service_key(library, monkeypatch):
    path, auth, _, source, _ = library
    headers = auth["owner"] | {"X-API-Key": "service"}
    with TestClient(gateway.app, base_url=ORIGIN) as c:
        url = "/v1/audio/" + source
        assert c.get(url, headers=headers | {"X-Story-Account": "wrong"}).status_code == 401
        assert c.get(url, headers=headers | {"Origin": "https://other.test"}).status_code == 403
        catalog.migrate(path, 5)
        assert c.get(url, headers=headers).status_code == 503
        catalog.migrate(path)
        assert c.get(url, headers=headers).status_code == 200
        monkeypatch.delenv("STORY_ORIGIN")
        assert c.get(url, headers=headers).status_code == 503


async def test_internal_discovery_ticket_is_single_use_and_route_bound(library):
    from app import media_access

    path, auth, pid, _, media = library
    route = "/v1/models"
    with TestClient(main.app, base_url=ORIGIN) as worker:
        target, headers = await media_access.upstream_request(route)
        assert target == "/_story" + route and set(headers) == {"X-Story-Relay"}
        assert worker.get(target, headers=auth["editor"]).status_code == 401
        assert worker.get("/_story/v1/jobs", headers=headers).status_code == 401
        assert worker.get(target + "?extra=1", headers=headers).status_code == 401
        assert worker.get(target, headers=headers).status_code == 200
        assert worker.get(target, headers=headers).status_code == 401
        _, expired = await media_access.upstream_request(route)
        with catalog.connect(path) as db:
            db.execute("UPDATE media_relays SET expires_at=0")
        assert worker.get(target, headers=expired).status_code == 401
        _, old = await media_access.upstream_request(route)
        with catalog.connect(path) as db:
            db.execute("INSERT INTO project_audio VALUES (?, ?)", (pid, media))
            with pytest.raises(sqlite3.IntegrityError):
                db.execute("INSERT INTO private_takes VALUES (?, ?)", ("invalid", pid))
        catalog.migrate(path, 0)
        catalog.migrate(path)
        with catalog.connect(path) as db:
            assert db.execute("SELECT media_id FROM project_audio").fetchone()[0] == media
            assert not db.execute("SELECT * FROM media_relays").fetchall()
        assert worker.get(target, headers=old).status_code == 401


@pytest.mark.parametrize("app", [gateway.app, main.app])
def test_initial_probe_only_selects_key_mode_when_unconfigured(app, library, monkeypatch):
    with TestClient(app, base_url=ORIGIN) as c:
        assert c.get("/v1/session").status_code == 401
        monkeypatch.delenv("STORY_CATALOG")
        assert c.get("/v1/session").status_code == 503
        monkeypatch.delenv("STORY_ORIGIN")
        assert c.get("/v1/session").status_code == 404


def test_sign_out_during_speech_hides_the_late_reply(library, monkeypatch):
    from fastapi.responses import JSONResponse

    path, auth, _, _, _ = library

    async def finish(*args):
        with catalog.connect(path) as db:
            db.execute("DELETE FROM sessions")
        return JSONResponse({"id": "late-result"})

    monkeypatch.setattr(gateway, "_forward", finish)
    providers = [{"id": "local", "available": True, "capability": "voice", "voices": []}]
    monkeypatch.setattr(gateway, "_CACHE", (time.monotonic(), (providers, {"local": "voice"}, [])))
    with TestClient(gateway.app, base_url=ORIGIN) as c:
        reply = c.post("/v1/audio/speech", headers=auth["owner"], json={"input": "hello"})
        assert reply.status_code == 401 and "late-result" not in reply.text


@pytest.mark.parametrize("app", [gateway.app, main.app])
def test_proxy_mount_preserves_account_mode(app, library, monkeypatch):
    _, auth, _, source, _ = library
    monkeypatch.delenv("API_KEY")
    with TestClient(app, base_url=ORIGIN, root_path="/api") as client:
        url = "/api/v1/audio/" + source
        assert client.get(url).status_code == 401
        assert client.get(url, headers=auth["editor"]).status_code == 404
        assert client.get(url, headers=auth["owner"]).content == b"012345"


def test_relay_uses_live_session_and_project(library, monkeypatch):
    from fastapi.responses import JSONResponse

    from app import media_access

    path, auth, pid, _, _ = library
    issued = []

    async def capture(*args):
        issued.append(await media_access.upstream_request("/v1/jobs?limit=2"))
        return JSONResponse({"id": "example"})

    monkeypatch.setattr(gateway, "_forward", capture)
    providers = [{"id": "local", "available": True, "capability": "voice", "voices": []}]
    monkeypatch.setattr(gateway, "_CACHE", (time.monotonic(), (providers, {"local": "voice"}, [])))
    headers = auth["editor"] | {"X-Story-Project": pid}
    with TestClient(gateway.app, base_url=ORIGIN) as c, TestClient(main.app) as worker:
        for _ in range(3):
            assert c.post("/v1/audio/speech", headers=headers, json={"input": "hello"}).status_code == 200
        (url, fresh), (_, revoked), (_, expired) = issued
        assert url == "/_story/v1/jobs?limit=2" and set(fresh) == {"X-Story-Relay"}
        assert worker.get(url, headers=fresh).status_code == 200
        assert worker.get(url, headers=fresh).status_code == 401
        with catalog.connect(path) as db:
            db.execute("DELETE FROM memberships WHERE role='editor'")
        assert worker.get(url, headers=revoked).status_code == 403
        assert worker.get(url, headers=revoked).status_code == 401
        with catalog.connect(path) as db:
            db.execute("DELETE FROM sessions")
        assert worker.get(url, headers=expired).status_code == 401
