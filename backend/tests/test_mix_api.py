"""A mix belongs to one saved revision, and only a current approver may receive it."""
from __future__ import annotations

import hashlib
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pytest
from fastapi.testclient import TestClient
from test_story_documents import ID, ORIGIN, URL
from test_story_documents import studio as studio

from app import catalog, gateway, grants, mixdown, storage, story_audio, story_documents

ACCOUNT, PROJECT, MATCH = "X-Story-Account", "X-Story-Project", "If-Match"
VERSION, HASH = "X-Story-Version", "X-Story-Mix-SHA256"


def permit(s, enabled=True, permission="approveMix"):
    with catalog.connect(s.path) as db:
        grants.change(db, s.ids["owner"], ID, account_id=s.ids["editor"], permission=permission, enabled=enabled)


@pytest.fixture
def mix(studio):
    s = studio
    s.tag = s.create()[MATCH]
    with TestClient(gateway.app, base_url=ORIGIN, root_path="/api") as client:
        def post(who="owner", *, omit=(), extra=(), tag=None, suffix="", body=None, status=200):
            fields = {**s.cookies[who], "Origin": ORIGIN, ACCOUNT: s.ids[who], PROJECT: ID,
                      MATCH: s.tag if tag is None else tag}
            result = client.post(URL + "/mix" + suffix, content=body,
                                 headers=[*((k, v) for k, v in fields.items() if k not in omit), *extra])
            assert result.status_code == status
            assert result.headers["cache-control"] == "no-store"
            if status == 200:
                assert result.headers["content-type"] == "audio/wav"
                assert result.content.startswith(b"RIFF")
                assert result.headers[VERSION] == fields[MATCH]
                assert result.headers[HASH] == hashlib.sha256(result.content).hexdigest()
            else:
                assert result.headers["content-type"] == "application/json"
                assert VERSION not in result.headers and HASH not in result.headers
                assert set(result.json()) <= {"detail", "audioId"}
                assert "Intro" not in result.text and str(s.path.parent) not in result.text
            return result

        yield post


def test_only_owner_or_individually_authorized_editor(studio, mix):
    s = studio
    permit(s, permission="offline")
    for who in ("editor", "viewer", "listener", "other"):
        mix(who, status=403)
    permit(s)
    before = s.path.read_bytes()
    assert mix().content == mix("editor").content
    assert s.path.read_bytes() == before
    permit(s, False)
    mix("editor", status=403)


def test_request_is_bound_to_the_login_project_and_exact_revision(studio, mix):
    s = studio
    for header, status in (("Origin", 403), ("Cookie", 401), (ACCOUNT, 401), (PROJECT, 403), (MATCH, 428)):
        mix(omit=[header], status=status)
    for header, value, status in (("Origin", ORIGIN, 403), (ACCOUNT, s.ids["owner"], 401),
                                  (PROJECT, ID, 403), (MATCH, s.tag, 412)):
        mix(extra=[(header, value)], status=status)
    for header, value, status in (("Origin", "https://other.test", 403), (ACCOUNT, s.ids["other"], 401),
                                  (PROJECT, "other", 403)):
        mix(omit=[header], extra=[(header, value)], status=status)
    for tag in ("", "*", "W/" + s.tag, s.tag[1:-1], s.tag + ", " + s.tag):
        mix(tag=tag, status=412)
    mix(suffix="?v=1", status=400)
    mix(extra=[("Range", "bytes=1-2")], status=400)
    mix(body=b"{}", status=400)
    mix(body=iter([b"a", b"b"]), status=400)


@pytest.mark.parametrize("failure", ["missing", "truncated", "replaced", "unpinned"])
def test_bad_source_reports_only_the_linked_id(studio, mix, failure):
    s = studio
    source = s.sources["owner"]
    path = storage.audio_path(source)
    if failure == "unpinned":
        with catalog.connect(s.path) as db:
            db.execute("DELETE FROM recording_hashes")
    elif failure == "missing":
        path.unlink()
    else:
        raw = path.read_bytes()
        path.write_bytes(raw[:-2] if failure == "truncated" else raw[:-1] + bytes([raw[-1] ^ 1]))
    mix("listener", status=403)
    assert mix(status=422).json()["audioId"] == source


@pytest.mark.parametrize("other,status", [("owner", 429), ("viewer", 403), ("unsigned", 401)])
def test_busy_mix_keeps_authority_checks_and_the_selected_revision(studio, mix, monkeypatch, other, status):
    s = studio
    entered, resume = threading.Event(), threading.Event()
    calls = []

    def hold(clips, sources):
        assert clips == s.doc["project"]["clips"]
        source = s.sources["owner"]
        assert sources == {source: story_audio.Attachment(source, 1, (".wav", hashlib.sha256(s.audio.getvalue()).hexdigest()))}
        calls.append(source)
        if len(calls) == 1:
            entered.set()
            assert resume.wait(10)
        return s.audio.getvalue()

    monkeypatch.setattr(mixdown, "render", hold)
    with ThreadPoolExecutor(max_workers=1) as pool:
        request = pool.submit(mix)
        try:
            assert entered.wait(5)
            if other == "unsigned":
                mix(omit=["Cookie"], status=status)
            else:
                mix(other, status=status)
            changed = {"schemaVersion": 1, "project": {**s.doc["project"], "clips": []}}
            latest = s.send("editor", "PUT", URL, changed, {MATCH: s.tag})
            assert latest.status_code == 200 and latest.headers["etag"] != s.tag
        finally:
            resume.set()
        assert request.result(timeout=5).content == s.audio.getvalue()
    mix(status=412)
    assert calls == [s.sources["owner"]]


@pytest.mark.parametrize("change,status", [
    ("grant", 403), ("role", 403), ("expired", 401), ("logout", 401), ("missing", 403), ("storage", 403),
])
def test_recheck_before_delivery(studio, mix, monkeypatch, change, status):
    s = studio
    permit(s)
    calls = []

    def interrupt(clips, sources):
        calls.append(True)
        with closing(sqlite3.connect(s.path, timeout=0)) as db, db:
            db.execute("BEGIN EXCLUSIVE")
            db.execute({
                "role": "UPDATE memberships SET role='viewer' WHERE role='editor'",
                "expired": "UPDATE sessions SET expires_at=1",
                "logout": "DELETE FROM sessions",
            }.get(change, "DELETE FROM editor_grants"))
        if change == "storage":
            raise OSError("storage unavailable")
        if change == "missing":
            raise mixdown.RecordingError(s.sources["owner"])
        return s.audio.getvalue()

    monkeypatch.setattr(mixdown, "render", interrupt)
    assert "audioId" not in mix("editor", status=status).json()
    assert calls == [True]


@pytest.mark.parametrize("reason", ["invalid", "foreign", "unspecified"])
def test_render_errors_cannot_echo_private_details(studio, mix, monkeypatch, reason):
    def reject(clips, sources):
        if reason != "invalid":
            exc = mixdown.RecordingError(studio.sources["other"])
            if reason == "unspecified":
                del exc.source
            raise exc
        raise ValueError("private renderer detail")

    monkeypatch.setattr(mixdown, "render", reject)
    result = mix(status=422)
    assert result.json() == {"detail": "Mix unavailable"}


def test_denied_or_incomplete_request_never_starts_rendering(studio, mix, monkeypatch):
    calls = []

    def unexpected(clips, sources):
        calls.append(True)
        return studio.audio.getvalue()

    monkeypatch.setattr(mixdown, "render", unexpected)
    mix("editor", status=403)
    mix("viewer", status=403)
    mix("owner", tag="*", status=412)
    with catalog.connect(studio.path) as db:
        db.execute("DELETE FROM recording_hashes")
    mix(status=422)
    assert not calls


def test_invalid_saved_timeline(studio, mix, monkeypatch):
    def invalid(*args):
        raise ValueError("private metadata")

    monkeypatch.setattr(story_documents, "open_story", invalid)
    assert mix(status=422).json() == {"detail": "Mix unavailable"}


@pytest.mark.parametrize("failure", [OSError, PermissionError])
def test_failed_render_releases_capacity(studio, mix, monkeypatch, failure):
    def fail(*args):
        raise failure("temporary storage unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(mixdown, "render", fail)
        mix(status=503)
    mix()
