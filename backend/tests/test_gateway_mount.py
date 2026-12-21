"""First use with a proxy that retains the API prefix in the ASGI scope."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import catalog, gateway, import_media, main, sessions, storage

ORIGIN = "https://story.test"
PASSWORD = "disposable test phrase"


@pytest.fixture
def mounted(tmp_path, monkeypatch):
    path = tmp_path / "mounted.db"
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("STORY_ORIGIN", ORIGIN)
    monkeypatch.setenv("API_KEY", "worker-only")
    catalog.migrate(path)
    sessions.bootstrap(path, "admin", PASSWORD)
    with TestClient(gateway.app, base_url=ORIGIN, root_path="/api", headers={"Origin": ORIGIN}) as client:
        yield client


def login(client, name):
    result = client.post("/api/v1/session", json={"login": name, "password": PASSWORD})
    assert result.status_code == 200
    return result.json()["id"]


def enroll(client, name, kind, **scope):
    invite = client.post("/api/v1/invitations", json={"login": name, "kind": kind, **scope})
    assert invite.status_code == 201
    client.delete("/api/v1/session")
    data = {"code": invite.json()["code"], "login": name, "password": PASSWORD}
    accepted = client.post("/api/v1/invitations/accept", json=data)
    assert accepted.status_code == 200
    assert accepted.json()["kind"] == ("full" if kind == "full" else "guest")
    assert client.post("/api/v1/invitations/accept", json=data).status_code == 403
    return login(client, name)


def test_mounted_project_onboarding_and_removal(mounted):
    login(mounted, "admin")
    enroll(mounted, "owner", "full")
    project = mounted.post("/api/v1/projects", json={"title": "Harbor"})
    assert project.status_code == 201
    story = project.json()["id"]
    base = f"/api/v1/projects/{story}"
    guest = enroll(mounted, "guest", "project", projectId=story, role="editor")
    assert mounted.get("/api/v1/projects").json()["projects"] == [{**project.json(), "role": "editor"}]
    assert mounted.post("/api/v1/projects", json={"title": "Independent"}).status_code == 403
    assert mounted.get(base + "/access").json()["role"] == "editor"
    login(mounted, "admin")
    assert mounted.get(base + "/access").status_code == 403
    for old, new in (("editor", "viewer"), ("viewer", "remove")):
        login(mounted, "owner")
        change = {"accountId": guest, "previousRole": old, "role": new}
        assert mounted.post(base + "/members", json=change).status_code == 200
        login(mounted, "guest")
        if new == "viewer":
            assert mounted.get(base + "/access").json()["actions"] == ["readTimeline", "listen"]
    assert mounted.get(base + "/access").status_code == 403
    assert mounted.get("/api/v1/projects").json() == {"projects": []}


def test_mounted_imported_voice_has_no_grants(mounted):
    reference = storage.save_voice_reference(b"sample", "Private sample")
    result = import_media.run("admin", import_media.run("admin")["manifest"])
    assert result["status"] == "imported"
    login(mounted, "admin")
    response = mounted.get("/api/v1/voice-permissions")
    assert response.status_code == 200
    assert response.json() == {"voices": [
        {"id": result["items"][0]["media_id"], "label": reference["id"], "grants": []},
    ]}


@pytest.mark.parametrize(("app", "route", "expected"), [
    (gateway.app, "/health", 200),
    (gateway.app, "/health/ready", 503),
    (main.app, "/health", 200),
])
def test_mounted_probes_with_service_key(app, route, expected, monkeypatch, use_providers):
    monkeypatch.setenv("API_KEY", "worker-only")
    monkeypatch.setattr(gateway, "UPSTREAMS", {})
    monkeypatch.setattr(gateway, "_CACHE", None)
    monkeypatch.setattr(gateway, "_REQUIRED_SEEN", {})
    use_providers()
    with TestClient(app, base_url=ORIGIN, root_path="/studio/api") as client:
        assert client.get("/studio/api" + route).status_code == expected
        # The proxy mount must not exempt any service route from the key.
        assert client.get("/studio/api/v1/storage").status_code == 401
        assert client.get("/studio/api/health/other").status_code == 401
