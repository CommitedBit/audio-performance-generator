"""Gateway identities stay separate from the service key and model APIs."""
from __future__ import annotations

import sqlite3
from contextlib import closing

import pytest
from fastapi.testclient import TestClient

from app import catalog, gateway

ORIGIN = "https://story.test"
URL = "/v1/session"
COOKIE = "__Host-story"
SECRET = "only a disposable passphrase"


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("STORY_CATALOG", str(tmp_path / "catalog.db"))
    monkeypatch.setenv("STORY_ORIGIN", ORIGIN)
    monkeypatch.setenv("API_KEY", "server-only")
    with TestClient(gateway.app, base_url=ORIGIN, headers={"Origin": ORIGIN}) as c:
        yield c


def test_gateway_only_and_no_remote_setup(client, tmp_path, monkeypatch):
    assert client.get(URL).status_code == 503
    assert not (tmp_path / "catalog.db").exists()
    assert client.post("/v1/setup", headers={"X-API-Key": "server-only"}).status_code == 404
    assert client.get("/v1/models").status_code == 503
    monkeypatch.delenv("STORY_CATALOG")
    assert client.get(URL).status_code == 503
    monkeypatch.delenv("STORY_ORIGIN")
    assert client.get(URL).status_code == 404


def test_credential_errors_never_reflect_input(client, tmp_path):
    catalog.migrate(tmp_path / "catalog.db")
    for payload in ({"login": SECRET}, {"login": "me", "password": SECRET, "admin": True},
                    {"login": "me", "password": [SECRET]}, [SECRET]):
        response = client.post(URL, json=payload)
        assert response.status_code == 400
        assert SECRET not in response.text
        assert response.headers["cache-control"] == "no-store"
    assert client.post(URL, content=SECRET).status_code == 415
    assert client.post(URL, content=b"{" * 5000, headers={"content-type": "application/json"}).status_code == 413
    for raw in ('{"login":"a","login":"b","password":"wrong"}',
                '{"login":"a","password":"x","password":"y"}'):
        assert client.post(URL, content=raw, headers={"content-type": "application/json"}).status_code == 400


@pytest.mark.parametrize("origin", ["null", "https://other.test", "http://story.test", ""])
def test_session_mutations_require_configured_origin(client, origin):
    for method in ("POST", "DELETE"):
        assert client.request(method, URL, headers={"Origin": origin}).status_code == 403


def test_installer_and_rotation(client, tmp_path, monkeypatch):
    from app import records, sessions, setup_admin

    path = tmp_path / "catalog.db"
    monkeypatch.setattr(setup_admin, "getpass", lambda prompt: SECRET)
    setup_admin.main("alice")
    with pytest.raises(SystemExit):
        setup_admin.main("bob")
    with catalog.connect(path) as db:
        bob = records.create_account(db, "Bob")
        sessions.enroll(db, bob, "bob", SECRET)
    assert client.get(URL).status_code == 401
    reply = client.post(URL, json={"login": "alice", "password": SECRET})
    assert reply.status_code == 200
    assert reply.json()["admin"] is True
    cookie = reply.headers["set-cookie"].lower()
    for attribute in ("secure", "httponly", "samesite=strict", "path=/"):
        assert attribute in cookie
    assert "domain=" not in cookie
    old = client.cookies[COOKIE]
    assert old not in reply.text and SECRET not in reply.text
    assert client.get(URL).json() == reply.json()
    assert client.post(URL, json={"login": "bob", "password": "wrong"}).status_code == 401
    assert client.get(URL).json() == reply.json()
    monkeypatch.setattr(gateway, "UPSTREAMS", {})
    monkeypatch.setattr(gateway, "_CACHE", None)
    assert client.get("/v1/models").status_code == 200

    switched = client.post(URL, json={"login": "bob", "password": SECRET})
    assert switched.json() == {"id": bob, "name": "Bob", "kind": "full", "admin": False}
    assert not sessions.current(path, old)
    assert client.get(URL, headers={"Cookie": f"{COOKIE}={old}"}).status_code == 401
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("UPDATE sessions SET expires_at=0")
    assert client.get(URL).status_code == 401
    assert client.post(URL, json={"login": "bob", "password": SECRET}).status_code == 200
    active = client.cookies[COOKIE]
    assert client.delete(URL).status_code == 204
    assert COOKIE not in client.cookies
    assert not sessions.current(path, active)
    assert client.get(URL).status_code == 401
    assert client.delete(URL).status_code == 204
