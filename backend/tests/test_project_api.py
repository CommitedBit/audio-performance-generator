"""Check the cookie boundary and invitation flows against the actual gateway."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import catalog, gateway, sessions

ORIGIN = "https://story.test"
SECRET = "disposable account phrase"
PROJECTS = "/v1/projects"
INVITE = "/v1/invitations"
ACCEPT = INVITE + "/accept"
SESSION = "/v1/session"


@pytest.fixture
def client(tmp_path, monkeypatch):
    path = tmp_path / "catalog.db"
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("STORY_ORIGIN", ORIGIN)
    monkeypatch.setenv("API_KEY", "services")
    catalog.migrate(path)
    sessions.bootstrap(path, "admin", SECRET)
    with TestClient(gateway.app, base_url=ORIGIN, headers={"Origin": ORIGIN}) as c:
        yield c


def login(client, name):
    result = client.post(SESSION, json={"login": name, "password": SECRET})
    assert result.status_code == 200
    return result.json()


def issue(client, **body):
    result = client.post(INVITE, json=body)
    assert result.status_code == 201
    assert result.headers["cache-control"] == "no-store"
    return result.json()["code"]


def test_private_projects_and_scoped_guest(client):
    admin = login(client, "admin")
    code = issue(client, kind="full", login="Pat")
    data = {"login": "pat", "password": SECRET, "code": code}
    assert client.post(ACCEPT, json=data).status_code == 400
    client.delete(SESSION)
    assert client.post(ACCEPT, json=data).json() == {"kind": "full", "projectId": None, "role": None}
    assert client.get(SESSION).status_code == 401
    assert client.post(ACCEPT, json=data).status_code == 403
    pat = login(client, "pat")
    assert pat["kind"] == "full" and not pat["admin"]
    assert client.post(INVITE, json={"kind": "full", "login": "cam"}).status_code == 403
    result = client.post(PROJECTS, json={"title": " Harbor "}, headers={"X-Story-Account": pat["id"]})
    assert result.status_code == 201
    story = result.json()
    assert story == {"title": "Harbor", "id": story["id"], "role": "owner"}
    assert client.post(PROJECTS, json={"title": "Private"}).status_code == 201
    invite = {"kind": "project", "login": "cam", "projectId": story["id"], "role": "editor"}
    code = issue(client, **invite)
    client.delete(SESSION)
    guest = client.post(ACCEPT, json={"code": code, "login": "cam", "password": SECRET})
    assert guest.json() == {"kind": "guest", "projectId": story["id"], "role": "editor"}
    cam = login(client, "cam")
    assert client.get(PROJECTS).json() == {"projects": [{**story, "role": "editor"}]}
    assert client.post(PROJECTS, json={"title": "Mine"}, headers={"X-API-Key": "services"}).status_code == 403
    assert client.post(INVITE, json={**invite, "login": "another"}).status_code == 403

    assert login(client, "admin") == admin
    assert client.get(PROJECTS).json() == {"projects": []}
    assert client.post(INVITE, json={**invite, "login": "another"}).status_code == 403
    code = issue(client, kind="full", login="cam")
    assert client.post(ACCEPT, json={"code": code}).status_code == 403
    assert login(client, "cam") == cam
    assert client.post(ACCEPT, json={"code": code}).json()["kind"] == "full"
    assert client.get(SESSION).json() == {**cam, "kind": "full"}
    assert client.post(PROJECTS, json={"title": "My first story"}).status_code == 201


def test_no_legacy_key_or_stale_tab_authority(client, monkeypatch, tmp_path):
    for method, path, data in (
        ("GET", PROJECTS, None), ("POST", PROJECTS, {"title": "Private"}),
        ("POST", INVITE, {"kind": "full", "login": "pat"}), ("POST", ACCEPT, {"code": "unknown"}),
    ):
        for headers, status in (({"X-API-Key": "services"}, 401), ({"Origin": "null"}, 403)):
            reply = client.request(method, path, json=data, headers=headers)
            assert reply.status_code == status
            assert reply.headers["cache-control"] == "no-store"
    login(client, "admin")
    monkeypatch.setattr(gateway, "UPSTREAMS", {})
    monkeypatch.setattr(gateway, "_CACHE", None)
    assert client.get("/v1/models").status_code == 200
    assert client.get(PROJECTS, headers={"X-Story-Account": "other"}).status_code == 401
    assert client.post(PROJECTS, json={"title": "Oops"}, headers={"X-Story-Account": "other"}).status_code == 401
    assert client.get(PROJECTS).json() == {"projects": []}
    catalog.migrate(tmp_path / "catalog.db", target=2)
    assert client.get(PROJECTS).status_code == 503
    assert client.post(PROJECTS, json={"title": "Oops"}).status_code == 503
    monkeypatch.delenv("STORY_ORIGIN")
    assert client.get(PROJECTS).status_code == 404


def test_strict_bounded_fields_and_generic_errors(client):
    login(client, "admin")
    assert client.post(INVITE, content=b"secret").status_code == 415
    for path, payload in (
        (PROJECTS, '{"title":"secret","title":"secret"}'), (PROJECTS, '{"title":"secret\\ud800"}'),
        (PROJECTS, '{"title":"secret","ownerId":"me"}'), (PROJECTS, '{"title":"  "}'),
        (PROJECTS, '{"title":"secret\\u0000"}'), (PROJECTS, '{"title":"' + 'a' * 161 + '"}'),
        (INVITE, '{"kind":"project","login":"secret","projectId":null,"role":null}'),
        (INVITE, '{"kind":"full","login":"secret","role":"editor"}'),
        (ACCEPT, '{"code":"secret","login":"hidden"}'),
    ):
        result = client.post(path, content=payload, headers={"content-type": "application/json"})
        assert result.status_code == 400
        assert "secret" not in result.text
    assert client.post(ACCEPT, json={"code": "a" * 4096}).status_code == 413
    assert client.get(PROJECTS).json() == {"projects": []}


def test_unknown_acceptance_fields_are_rejected_even_before_sign_in(client):
    result = client.post(ACCEPT, json={"code": "unused", "login": "new", "password": SECRET, "role": "editor"})
    assert result.status_code == 400


def test_revoked_cookie_cannot_block_signup_or_sign_a_user_in(client):
    login(client, "admin")
    code = issue(client, kind="full", login="lee")
    old = client.cookies["__Host-story"]
    client.delete(SESSION)
    client.headers["Cookie"] = f"__Host-story={old}"
    assert client.post(ACCEPT, json={"code": code}).status_code == 401
    assert client.post(ACCEPT, json={"code": code, "login": "lee", "password": SECRET}).status_code == 200
    assert client.get(SESSION).status_code == 401
