"""Project reads and delayed writes must reflect the authority still held by this session."""
from __future__ import annotations

import asyncio
import hashlib
import json
import secrets
import sqlite3
import time
from contextlib import closing

import pytest
from fastapi.testclient import TestClient
from starlette.requests import ClientDisconnect
from test_story_documents import AUDIO_HASH, ID, ORIGIN, SCOPED, URL, _play
from test_story_documents import studio as studio

from app import catalog, gateway, main, project_api, storage, story_audio, story_documents

WATCH = "X-Story-Watch"
ROLE = "X-Story-Role"
SINCE = "X-Story-Since"


def watch(s, previous, *, since=None):
    headers = {**SCOPED, "X-Story-Account": s.ids["editor"], WATCH: previous}
    if since is not None:
        headers[SINCE] = since
    return s.send("editor", url=URL + "/live", headers=headers)


def change(s, previous, role):
    result = s.send("owner", "POST", URL + "/members",
                    {"accountId": s.ids["editor"], "previousRole": previous, "role": role})
    assert result.status_code == 200


@pytest.mark.parametrize("timeline", [True, False])
def test_idle_watch_releases_the_connection_for_queued_edits(studio, monkeypatch, timeline):
    tag = studio.create()["If-Match"]
    waits = []

    async def idle(request, delay):
        # WebKit may leave an abandoned HTTP/1 poll connected until its deadline.
        assert delay > 0
        waits.append(delay)
        return False

    monkeypatch.setattr(project_api, "monotonic", lambda: sum(waits))
    monkeypatch.setattr(project_api, "_disconnected", idle)
    reply = watch(studio, "editor", since=tag if timeline else None)
    assert reply.status_code == 204 and not reply.content
    assert reply.headers[ROLE] == "editor" and "etag" not in reply.headers
    assert waits == pytest.approx([0.3] * 4)


@pytest.mark.parametrize("route,partial", [("activity", False), ("activity", True), ("edits", True)])
async def test_only_activity_handles_disconnect_before_complete_body(studio, monkeypatch, route, partial):
    headers = {
        **studio.cookies["editor"], **SCOPED, **studio.create(), "X-Story-Account": studio.ids["editor"],
        "Origin": ORIGIN, "Content-Type": "application/json",
    }
    scope = {
        "type": "http", "http_version": "1.1", "scheme": "https", "method": "POST",
        "path": URL + "/" + route, "root_path": "/api", "query_string": b"",
        "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()],
    }
    sent = []
    chunks = [b'{"state":"leave",'] if partial else []

    async def receive():
        await asyncio.sleep(0)
        if chunks:
            return {"type": "http.request", "body": chunks.pop(), "more_body": True}
        return {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    def unexpected(*args):
        pytest.fail("an abandoned request reached the catalog")

    monkeypatch.setattr(project_api, "_command", unexpected)
    request = asyncio.wait_for(gateway.app(scope, receive, send), 1)
    if route == "edits":
        with pytest.raises(ClientDisconnect):
            await request
        return
    await request
    assert sent[0]["status"] == 400 and dict(sent[0]["headers"])[b"cache-control"] == b"no-store"
    assert not chunks
    body = b"".join(m.get("body", b"") for m in sent)
    assert json.loads(body) == {"detail": "Incomplete activity update"}


def test_complete_malformed_activity_still_follows_json_validation(studio):
    headers = {**SCOPED, **studio.create(), "X-Story-Account": studio.ids["editor"], "Content-Type": "application/json"}
    reply = studio.send("editor", "POST", URL + "/activity", headers=headers, raw=b'{"state":"leave",')
    assert reply.status_code == 400 and reply.json() == {"detail": "Expected string fields"}


def test_role_changed_between_polls_returns_without_waiting(studio, monkeypatch):
    s = studio
    tag = s.create()["If-Match"]
    waits = []

    async def unexpected(request, delay):
        waits.append(delay)
        return True

    monkeypatch.setattr(project_api, "_disconnected", unexpected)
    change(s, "editor", "viewer")
    for since in (tag, None):
        reply = watch(s, "editor", since=since)
        assert reply.status_code == 204 and not reply.content
        assert reply.headers[ROLE] == "viewer" and "etag" not in reply.headers
        assert not waits
    for role in ("listener", "remove"):
        change(s, "viewer" if role == "listener" else "listener", role)
        for since in (tag, None):
            reply = watch(s, "owner", since=since)
            assert reply.status_code == 403 and ROLE not in reply.headers
    assert not waits


def test_changed_document_still_arrives_with_current_role_and_watch_capability(studio):
    s = studio
    tag = s.create()["If-Match"]
    assert s.send("editor").headers[WATCH] == "1"
    change(s, "editor", "viewer")
    s.doc["project"]["clips"][0]["start"] = 12
    saved = s.send("owner", "PUT", URL, s.doc, {"If-Match": tag})
    reply = watch(s, "editor", since=tag)
    assert reply.status_code == 200 and reply.content == saved.content
    assert reply.headers[ROLE] == "viewer" and reply.headers["etag"] == saved.headers["etag"]
    assert reply.headers[WATCH] == "1"


def test_access_only_watch_never_reads_or_returns_a_document(studio, monkeypatch):
    s = studio
    s.create()
    pauses = []

    async def between(request, delay):
        pauses.append(delay)
        assert len(pauses) == 1
        with closing(sqlite3.connect(s.path, timeout=0)) as db, db:
            db.execute("BEGIN EXCLUSIVE")
            db.execute("UPDATE memberships SET role='viewer' WHERE role='editor'")

    def unexpected(*args):
        pytest.fail("role-only watch consulted the story")

    monkeypatch.setattr(story_documents, "changed_story", unexpected)
    monkeypatch.setattr(project_api, "_disconnected", between)
    reply = watch(s, "editor")
    assert len(pauses) == 1
    assert reply.status_code == 204 and not reply.content
    assert reply.headers[ROLE] == "viewer" and "etag" not in reply.headers
    monkeypatch.setattr(project_api, "LIVE_WAIT", 0)
    assert watch(s, "viewer").status_code == 204
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM sessions WHERE account_id=?", (s.ids["editor"],))
    assert watch(s, "viewer").status_code == 401


def test_watch_hint_is_never_authority_and_must_be_single(studio, monkeypatch):
    s = studio
    tag = s.create()["If-Match"]
    monkeypatch.setattr(project_api, "LIVE_WAIT", 0)
    for value in ("", "listener", "Editor", "editor, viewer", "other"):
        assert watch(s, value, since=tag).status_code == 400
    headers = {**SCOPED, **s.cookies["editor"], "X-Story-Account": s.ids["editor"]}
    with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
        reply = client.get(URL + "/live", headers=[*headers.items(), (WATCH, "editor"), (WATCH, "editor")])
        assert reply.status_code == 400
    assert watch(s, "owner").headers[ROLE] == "editor"


@pytest.mark.parametrize("event,status", [
    ("viewer", 206), ("listener", 403), ("removed", 403), ("logout", 401), ("unlinked", 404), ("pin", 404),
])
def test_access_rechecked_after_copy_before_sending_a_range(studio, monkeypatch, event, status):
    s = studio
    s.create()
    verify = story_audio.Attachment.verify

    def change_during_copy(self, snapshot):
        result = verify(self, snapshot)
        with closing(sqlite3.connect(s.path, timeout=0)) as db, db:
            db.execute("BEGIN EXCLUSIVE")
            if event in ("viewer", "listener"):
                db.execute("UPDATE memberships SET role=? WHERE role='editor'", (event,))
            elif event == "removed":
                db.execute("DELETE FROM memberships WHERE role='editor'")
            elif event == "logout":
                db.execute("DELETE FROM sessions WHERE account_id=?", (s.ids["editor"],))
            elif event == "unlinked":
                db.execute("DELETE FROM project_audio")
            elif event == "pin":
                db.execute("UPDATE recording_hashes SET sha256=?", ("0"*64,))
        return result

    monkeypatch.setattr(story_audio.Attachment, "verify", change_during_copy)
    reply = _play(s, actor="editor", Range="bytes=0-31")
    assert reply.status_code == status
    if event == "viewer":
        assert reply.content == s.audio.getvalue()[:32] and reply.headers[AUDIO_HASH]
    else:
        assert not reply.content.startswith(b"RIFF") and AUDIO_HASH not in reply.headers
        assert "etag" not in reply.headers and "content-range" not in reply.headers
    assert not list(storage.audio_path(s.sources["owner"]).parent.parent.glob(".play-*"))


def test_internal_recording_rechecks_original_session_without_reusing_ticket(studio, monkeypatch):
    s = studio
    s.create()
    route = "/v1/audio/" + s.sources["owner"]
    ticket = secrets.token_urlsafe(32)
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO media_relays SELECT ?, 'GET', ?, ?, digest, ? FROM sessions WHERE account_id=?",
                   (hashlib.sha256(ticket.encode()).digest(), route, int(time.time()) + 30, ID, s.ids["viewer"]))
    verify = story_audio.Attachment.verify

    def revoke(self, snapshot):
        result = verify(self, snapshot)
        with catalog.connect(s.path) as db:
            assert not db.execute("SELECT 1 FROM media_relays").fetchone()
            db.execute("DELETE FROM sessions WHERE account_id=?", (s.ids["viewer"],))
        return result

    monkeypatch.setattr(story_audio.Attachment, "verify", revoke)
    with TestClient(main.app, base_url=ORIGIN) as worker:
        reply = worker.get("/_story"+route, headers={"X-Story-Relay": ticket, **s.cookies["owner"]})
        assert reply.status_code == 401 and AUDIO_HASH not in reply.headers


@pytest.mark.parametrize("method,path", [("POST", "/audio/speech"), ("GET", "/jobs/x"), ("DELETE", "/jobs/x")])
@pytest.mark.parametrize("change,status", [("demote", 403), ("logout", 401)])
def test_late_private_job_response_requires_current_session_and_editor(studio, monkeypatch, method, path, change, status):
    from fastapi.responses import JSONResponse

    s = studio
    s.create()
    providers = [{"id": "local", "available": True, "capability": "voice", "voices": []}]
    monkeypatch.setattr(gateway, "_CACHE", (time.monotonic(), (providers, {"local": "voice"}, [])))

    async def delayed(*args):
        with catalog.connect(s.path) as db:
            if change == "demote":
                db.execute("UPDATE memberships SET role='viewer' WHERE account_id=?", (s.ids["editor"],))
            else:
                db.execute("DELETE FROM sessions WHERE account_id=?", (s.ids["editor"],))
        return JSONResponse({"id": "late-private", "audio_id": "another-take"})

    monkeypatch.setattr(gateway, "_forward", delayed)
    monkeypatch.setattr(gateway, "_proxy_job", delayed)
    headers = {**SCOPED, "X-Story-Account": s.ids["editor"]}
    reply = s.send("editor", method, "/api/v1"+path, {"input": "line"} if method == "POST" else None, headers)
    assert reply.status_code == status
    assert "late-private" not in reply.text and "another-take" not in reply.text


def test_library_download_hint_tracks_only_live_editor_offline_grant(studio):
    from test_story_documents import BASE, LIBRARY

    s = studio
    s.create()
    editor = s.ids["editor"]
    grant = {"accountId": editor, "permission": "offline", "enabled": "true"}

    def rows(actor="editor"):
        return {p["id"]: p for p in s.send(actor, url=LIBRARY).json()["projects"]}

    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO projects VALUES ('other-project',?,'Title')", (s.ids["owner"],))
        db.execute("INSERT INTO memberships VALUES ('other-project',?,'editor')", (editor,))
    assert "canDownload" not in rows()[ID]
    assert s.send("owner", "POST", URL+"/permissions", grant).status_code == 200
    assert rows()[ID]["canDownload"] is True and "canDownload" not in rows()["other-project"]
    assert "canCopy" not in rows()[ID]
    assert all("canDownload" not in rows(actor)[ID] for actor in ("owner", "viewer", "listener"))
    assert all("canDownload" not in p for p in s.send("editor", url=BASE).json()["projects"])
    assert s.send("owner", "POST", URL+"/permissions", dict(grant, enabled="false")).status_code == 200
    assert "canDownload" not in rows()[ID]
    assert s.send("owner", "POST", URL+"/permissions", grant).status_code == 200
    with catalog.connect(s.path) as db:
        db.execute("UPDATE editor_grants SET grantor_id=?", (s.ids["other"],))
    assert "canDownload" not in rows()[ID]
    assert s.send("owner", "POST", URL+"/permissions", grant).status_code == 200
    change(s, "editor", "viewer")
    assert "canDownload" not in rows()[ID]
    change(s, "viewer", "editor")
    assert "canDownload" not in rows()[ID]
