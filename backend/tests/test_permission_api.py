"""The gateway discloses each permission only to the relevant parties."""
from __future__ import annotations

import hashlib
import secrets
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app import catalog, gateway, records

ORIGIN = "https://story.test"
VOICES = "/v1/voice-permissions"
EMPTY = {"approveMix": False, "offline": False, "copy": False, "voices": []}


@pytest.fixture
def story(tmp_path, monkeypatch):
    path = tmp_path / "catalog.db"
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("STORY_ORIGIN", ORIGIN)
    monkeypatch.setenv("API_KEY", "service")
    catalog.migrate(path)
    ids, cookies = {}, {}
    with catalog.connect(path) as db:
        for name in ("owner", "editor", "guest", "viewer", "listener", "sample", "admin"):
            uid = ids[name] = records.create_account(db, name, kind="guest" if name == "guest" else "full")
            db.execute("INSERT INTO credentials VALUES (?, ?, ?, ?, ?)", (uid, name, b"", b"", name == "admin"))
            token = cookies[name] = secrets.token_urlsafe(32)
            db.execute("INSERT INTO sessions VALUES (?, ?, ?)",
                       (hashlib.sha256(token.encode()).digest(), uid, int(time.time()) + 300))
        project = records.create_project(db, ids["owner"], "Private project")
        other = records.create_project(db, ids["owner"], "Other story")
        for pid in (project, other):
            for name in ("editor", "guest", "viewer", "listener"):
                role = "editor" if name == "guest" else name
                db.execute("INSERT INTO memberships VALUES (?, ?, ?)", (pid, ids[name], role))
        voice = records.register_media(db, ids["sample"], "voice", "private-sample")
        audio = records.register_media(db, ids["sample"], "audio", "private-song")
        own = records.register_media(db, ids["owner"], "voice", "other-sample")

    with TestClient(gateway.app, base_url=ORIGIN, headers={"Origin": ORIGIN}) as client:
        def request(name, body=None, *, url=None, headers=None):
            auth = {"Cookie": f"__Host-story={cookies[name]}"} if name else {}
            result = client.request("GET" if body is None else "POST", url or base + "/permissions",
                                    json=body, headers={**auth, **(headers or {})})
            assert result.headers["cache-control"] == "no-store"
            return result

        base = f"/v1/projects/{project}"
        yield SimpleNamespace(call=request, base=base, path=path, project=project, other=other,
                              ids=ids, audio=audio, voice=voice, own=own)


def test_project_grants_and_visibility(story):
    s = story
    before = s.call("owner").json()
    assert before["effective"] == {"approveMix": True, "offline": True, "copy": True, "voices": [s.own]}
    assert before["editors"] == [
        {"id": s.ids[name], "login": name, "full": name == "editor",
         "approveMix": False, "offline": False, "copy": False} for name in ("editor", "guest")
    ]
    for name in ("viewer", "listener", "sample", "admin"):
        assert s.call(name).status_code == 403
    expected = EMPTY.copy()
    for enabled in (True, False):
        for permission in ("copy", "offline", "approveMix"):
            body = {"accountId": s.ids["editor"], "permission": permission, "enabled": str(enabled).lower()}
            reply = s.call("owner", body)
            assert reply.status_code == 200 and reply.json()["editors"][0][permission] is enabled
            expected[permission] = enabled
            assert s.call("editor").json() == {"id": s.project, "role": "editor", "effective": expected}
            assert s.call("editor", url=f"/v1/projects/{s.other}/permissions").json()["effective"] == EMPTY
            assert s.call("guest").json()["effective"] == EMPTY
    assert s.call("owner").json() == before


def test_only_the_sample_owner_can_share_a_voice(story):
    s = story
    before = {"voices": [{"id": s.voice, "label": "private-sample", "grants": []}]}
    assert s.call("sample", url=VOICES).json() == before
    body = {"accountId": s.ids["guest"], "voiceId": s.voice, "projectId": s.project, "enabled": "true"}
    for name in ("admin", "owner", "editor", "guest", "viewer", "listener"):
        denied = s.call(name, body, url=VOICES)
        assert denied.status_code == 403 and s.voice not in denied.text
    for bad in ({"voiceId": s.audio}, {"voiceId": s.own}, {"accountId": s.ids["listener"]}):
        assert s.call("sample", {**body, **bad}, url=VOICES).status_code == 403
    for _ in range(2):
        grant = s.call("sample", body, url=VOICES)
        assert grant.json()["voices"][0]["grants"] == [{"projectId": s.project, "accountId": s.ids["guest"]}]
        assert "Private project" not in grant.text and "guest" not in grant.text
    assert s.call("guest").json()["effective"] == {**EMPTY, "voices": [s.voice]}
    assert s.call("guest", url=VOICES).json() == {"voices": []}
    assert s.call("editor").json()["effective"] == EMPTY
    assert s.voice not in s.call("owner").text
    assert "private-sample" not in s.call("guest").text
    assert s.call("guest", url=f"/v1/projects/{s.other}/permissions").json()["effective"] == EMPTY
    assert s.call("sample", {**body, "enabled": "false"}, url=VOICES).json() == before
    assert s.call("guest").json()["effective"] == EMPTY


def test_guest_copy_and_grant_escalation_rejected(story):
    s = story
    body = {"accountId": s.ids["guest"], "permission": "copy", "enabled": "true"}
    assert s.call("owner", body).status_code == 403
    for permission in ("offline", "approveMix"):
        body["permission"] = permission
        assert s.call("owner", body).status_code == 200
        for name in ("guest", "editor", "viewer", "listener", "sample", "admin"):
            assert s.call(name, {**body, "accountId": s.ids["editor"]}).status_code == 403
    assert s.call("guest").json()["effective"] == {**EMPTY, "offline": True, "approveMix": True}
    assert s.call("editor").json()["effective"] == EMPTY


def test_permission_routes_require_current_identity_and_exact_fields(story, monkeypatch):
    s = story
    project = {"accountId": s.ids["editor"], "permission": "offline", "enabled": "true"}
    voice = {"accountId": s.ids["editor"], "voiceId": s.voice, "projectId": s.project, "enabled": "true"}
    for actor, url, body in (("owner", s.base + "/permissions", project), ("sample", VOICES, voice)):
        for data in (None, body):
            assert s.call(None, data, url=url, headers={"X-API-Key": "service"}).status_code == 401
            assert s.call(actor, data, url=url, headers={"X-Story-Account": "other"}).status_code == 401
            assert s.call(actor, data, url=url, headers={"Origin": "null"}).status_code == 403
        for enabled in ("TRUE", "yes", "1", True, 1, [], None):
            assert s.call(actor, {**body, "enabled": enabled}, url=url).status_code == 400
        assert s.call(actor, {**body, "extra": "x"}, url=url).status_code == 400
    for permission in ("voice", "unknown", "manageMembers"):
        assert s.call("owner", {**project, "permission": permission}).status_code == 400
    assert s.call("editor").json()["effective"] == EMPTY
    catalog.migrate(s.path, target=4)
    assert s.call("owner", project).status_code == 503
    assert s.call("sample", voice, url=VOICES).status_code == 503
    monkeypatch.delenv("STORY_ORIGIN")
    assert s.call("owner").status_code == 404
    assert s.call("sample", url=VOICES).status_code == 404


def test_repromotion_clears_both_grants_only_in_this_project(story):
    s = story
    target = s.ids["editor"]
    for project in (s.project, s.other):
        offline = {"accountId": target, "permission": "offline", "enabled": "true"}
        assert s.call("owner", offline, url=f"/v1/projects/{project}/permissions").status_code == 200
        voice = {"accountId": target, "voiceId": s.voice, "projectId": project, "enabled": "true"}
        assert s.call("sample", voice, url=VOICES).status_code == 200
    for previous, role in (("editor", "viewer"), ("viewer", "editor")):
        change = {"accountId": target, "previousRole": previous, "role": role}
        assert s.call("owner", change, url=s.base + "/members").status_code == 200
        if role == "viewer":
            assert s.call("editor").status_code == 403
    assert s.call("editor").json()["effective"] == EMPTY
    other = s.call("editor", url=f"/v1/projects/{s.other}/permissions")
    assert other.json()["effective"] == {**EMPTY, "offline": True, "voices": [s.voice]}


def test_permission_views_ignore_a_previous_grantor_or_ineligible_account(story):
    s = story
    target = s.ids["editor"]
    permit = {"accountId": target, "permission": "copy", "enabled": "true"}
    voice = {"accountId": target, "voiceId": s.voice, "projectId": s.project, "enabled": "true"}
    assert s.call("owner", permit).status_code == 200
    assert s.call("sample", voice, url=VOICES).status_code == 200
    assert s.call("editor").json()["effective"] == {**EMPTY, "copy": True, "voices": [s.voice]}
    with catalog.connect(s.path) as db:
        db.execute("UPDATE accounts SET kind = 'guest' WHERE id = ?", (target,))
        db.execute("UPDATE media SET owner_id = ? WHERE id = ?", (s.ids["admin"], s.voice))
    assert s.call("owner").json()["editors"][0]["copy"] is False
    assert s.call("sample", url=VOICES).json() == {"voices": []}
    assert s.call("admin", url=VOICES).json()["voices"][0]["grants"] == []
    assert s.call("editor").json()["effective"] == EMPTY
    with catalog.connect(s.path) as db:
        db.execute("UPDATE accounts SET kind = 'full' WHERE id = ?", (target,))
        db.execute("UPDATE projects SET owner_id = ? WHERE id = ?", (s.ids["admin"], s.project))
    assert s.call("owner").status_code == 403
    assert s.call("admin").json()["editors"][0]["copy"] is False
    assert s.call("editor").json()["effective"] == EMPTY
