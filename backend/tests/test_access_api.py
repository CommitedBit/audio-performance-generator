"""Project responses and mutations must follow the current role on this story."""
from __future__ import annotations

import hashlib
import secrets
import sqlite3
import time

import pytest
from fastapi.testclient import TestClient

from app import catalog, gateway, invitations, records

ORIGIN = "https://story.test"
COOKIE = "__Host-story"
ACTIONS = {
    "owner": {"readTimeline", "editTimeline", "generate", "listen", "manageMembers"},
    "editor": {"readTimeline", "editTimeline", "generate", "listen"},
    "viewer": {"readTimeline", "listen"},
    "listener": {"listen"},
}
RENAME = {"trackId": "track-voice", "previousName": "Voice", "name": "  Private label  "}


@pytest.fixture
def story(tmp_path, monkeypatch):
    path = tmp_path / "roles.db"
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("STORY_ORIGIN", ORIGIN)
    monkeypatch.setenv("API_KEY", "service")
    catalog.migrate(path)
    ids = {}
    cookies = {}
    with catalog.connect(path) as db:
        for role in (*ACTIONS, "stranger"):
            uid = ids[role] = records.create_account(db, role, kind="guest" if role == "editor" else "full")
            db.execute("INSERT INTO credentials VALUES (?, ?, ?, ?, ?)", (uid, role, b"", b"", role == "stranger"))
            cookie = cookies[role] = secrets.token_urlsafe(32)
            db.execute("INSERT INTO sessions VALUES (?, ?, ?)",
                       (hashlib.sha256(cookie.encode()).digest(), uid, int(time.time()) + 300))
        project = records.create_project(db, ids["owner"], "Private")
        other = records.create_project(db, ids["listener"], "Another")
        for role in ("editor", "viewer", "listener"):
            db.execute("INSERT INTO memberships VALUES (?, ?, ?)", (project, ids[role], role))
    with TestClient(gateway.app, base_url=ORIGIN, headers={"Origin": ORIGIN}) as client:
        def request(role, route, data=None, *, target=project, headers=None):
            auth = {"Cookie": f"{COOKIE}={cookies[role]}"} if role else {}
            url = f"/v1/projects/{target}/{route}"
            return client.request("GET" if data is None else "POST", url, json=data, headers={**auth, **(headers or {})})

        yield request, path, ids, project, other


def test_role_responses_and_track_edit(story):
    request, _, ids, project, other = story
    edited = request("editor", "tracks", RENAME)
    assert edited.status_code == 200
    assert edited.json()["role"] == "editor" and "members" not in edited.json()
    for role, actions in ACTIONS.items():
        reply = request(role, "access")
        assert reply.status_code == 200 and reply.headers["cache-control"] == "no-store"
        body = reply.json()
        assert (body["id"], body["title"], body["role"]) == (project, "Private", role)
        assert set(body["actions"]) == actions and body["mix"] is None
        assert ("members" in body) == (role == "owner")
        assert ("tracks" in body) == (role != "listener")
        if role == "owner":
            assert {m["login"]: m["id"] for m in body["members"]} == {
                key: ids[key] for key in ("editor", "viewer", "listener")
            }
            assert request(role, "members").json() == {"members": body["members"]}
        else:
            assert request(role, "members").status_code == 403
        if role != "listener":
            assert request(role, "tracks").json() == {"tracks": body["tracks"]}
            assert {t["type"]: t["name"] for t in body["tracks"]} == {
                "voice": "Private label", "music": "Music", "sfx": "SFX",
            }
        else:
            assert set(body) == {"id", "title", "role", "actions", "mix"}
            assert request(role, "tracks").status_code == 403
            assert "Private label" not in reply.text
    for role in ("viewer", "listener"):
        assert request(role, "tracks", RENAME).status_code == 403
    assert request("owner", "tracks", RENAME).status_code == 409
    assert request("listener", "tracks", RENAME, target=other).status_code == 200
    assert request("owner", "tracks", {**RENAME, "previousName": "Private label", "name": "Intro"}).status_code == 200
    assert "Intro" not in request("listener", "tracks", target=other).text


def test_live_demotion_and_revocation(story):
    request, path, ids, project, _ = story
    with catalog.connect(path) as db:
        db.execute("DELETE FROM memberships WHERE account_id = ?", (ids["editor"],))
        code = invitations.issue(db, ids["owner"], "editor", project_id=project, role="editor")
        db.execute("INSERT INTO memberships VALUES (?, ?, 'editor')", (project, ids["editor"]))
    change = {"accountId": ids["editor"], "previousRole": "editor", "role": "listener"}
    for role in ("editor", "viewer", "listener", "stranger"):
        assert request(role, "members", change).status_code == 403
    assert request("editor", "tracks").status_code == 200
    updated = request("owner", "members", change)
    assert updated.status_code == 200
    assert any(m == {"id": ids["editor"], "login": "editor", "role": "listener"} for m in updated.json()["members"])
    assert request("editor", "tracks").status_code == 403
    assert request("editor", "tracks", RENAME).status_code == 403
    assert request("editor", "access").json()["actions"] == ["listen"]
    assert request("owner", "members", {**change, "role": "remove"}).status_code == 409
    remove = {**change, "previousRole": "listener", "role": "remove"}
    assert request("owner", "members", remove).status_code == 200
    assert request("editor", "access").status_code == 403
    with catalog.connect(path) as db, pytest.raises(PermissionError):
        invitations.redeem(db, code, actor_id=ids["editor"])


def test_cross_project_and_authentication(story):
    request, _, ids, _, other = story
    change = {"accountId": ids["editor"], "previousRole": "editor", "role": "remove"}
    for route, data in (("access", None), ("tracks", None), ("members", None), ("tracks", RENAME), ("members", change)):
        for role, headers, expected in (
            (None, {"X-API-Key": "service"}, 401), ("stranger", {"X-API-Key": "service"}, 403),
            ("owner", {"Origin": "https://elsewhere.test"}, 403), ("owner", {"X-Story-Account": ids["viewer"]}, 401),
        ):
            reply = request(role, route, data, headers=headers)
            assert reply.status_code == expected and reply.headers["cache-control"] == "no-store"
            assert "Private" not in reply.text and ids["editor"] not in reply.text
        assert request("owner", route, data, target=other).status_code == 403
        assert request("owner", route, data, target="f" * 32).status_code == 403
    assert request("listener", "members", change, target=other).status_code == 403
    assert request("owner", "audio").status_code == 401
    assert request("owner", "tracks/extra").status_code == 401


def test_malformed_commands_and_downgrade(story, monkeypatch):
    request, path, ids, _, _ = story
    assert request("owner", "tracks", RENAME).status_code == 200
    for bad in (
        {"name": " "}, {"name": "x\x00y"}, {"name": "a" * 81}, {"name": None},
        {"trackId": "other"}, {"actorId": ids["owner"]}, {"previousName": []},
    ):
        patch = {**RENAME, "previousName": "Private label", **bad}
        assert request("owner", "tracks", patch).status_code == 400
    change = {"accountId": ids["editor"], "previousRole": "editor"}
    for bad in (change, {**change, "role": "owner"}, {**change, "role": "viewer", "other": "ignored"}):
        assert request("owner", "members", bad).status_code == 400
    catalog.migrate(path, target=3)
    assert request("owner", "access").status_code == 503
    # These reads do not touch the v4 table, so a missing version guard
    # could otherwise return a partially working set of permissions.
    assert request("owner", "members").status_code == 503
    assert request("listener", "access").status_code == 503
    assert request("owner", "members", {**change, "role": "remove"}).status_code == 503
    catalog.migrate(path)
    assert "Private label" in request("editor", "tracks").text
    monkeypatch.delenv("STORY_ORIGIN")
    assert request("owner", "access").status_code == 404


def test_track_names_survive_upgrade_and_parking(tmp_path):
    path = tmp_path / "v3.db"
    catalog.migrate(path, target=3)
    with catalog.connect(path) as db:
        story = records.create_project(db, records.create_account(db, "Test"), "Draft")
    catalog.migrate(path, target=4)
    with catalog.connect(path) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 4
        db.execute("INSERT INTO track_names VALUES (?, 'track-voice', 'Dialogue')", (story,))
        for row in ((story, "track-voice", "Duplicate"), ("bad", "track-sfx", "FX"),
                    (story, "other", "Other"), (story, "track-sfx", " ")):
            with pytest.raises(sqlite3.IntegrityError):
                db.execute("INSERT INTO track_names VALUES (?, ?, ?)", row)
    for version in (3, 1, 0, 2, 4, 0, 4):
        catalog.migrate(path, target=version)
        if version == 4:
            with catalog.connect(path) as db:
                assert tuple(db.execute("SELECT * FROM track_names").fetchone()) == (story, "track-voice", "Dialogue")


def test_project_id_is_a_required_path_parameter():
    paths = gateway.app.openapi()["paths"]
    for resource in ("access", "tracks", "members"):
        for operation in paths["/v1/projects/{project_id}/" + resource].values():
            assert [(p["in"], p["name"], p["required"]) for p in operation.get("parameters", [])] == [
                ("path", "project_id", True)
            ]
