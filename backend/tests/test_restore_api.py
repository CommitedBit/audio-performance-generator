"""A history choice creates one new revision under the current Owner's authority."""
from __future__ import annotations

import copy
import hashlib
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from test_drafts import edit
from test_mix_api import ACCOUNT, MATCH, PROJECT, VERSION, permit
from test_mix_approval_api import request_mix as request_mix
from test_story_documents import ID, ORIGIN, URL
from test_story_documents import studio as studio

from app import catalog, gateway, storage, story_audio, versions

HISTORY = URL + "/versions"


def scope(s, actor):
    return {ACCOUNT: s.ids[actor], PROJECT: ID}


@pytest.fixture
def previous(studio, request_mix):
    s = studio
    s.original = s.tag
    s.original_bytes = s.send("owner").content
    s.next = copy.deepcopy(s.doc)
    s.next["project"].update(name="New script", clips=[])
    response = s.send("owner", "PUT", URL, s.next, {MATCH: s.tag})
    assert response.status_code == 200
    s.tag = response.headers["etag"]
    return s


def restore(s, *, actor="owner", number=1, status=200, replace=None, omit=(), extra=(), body=None, suffix=""):
    fields = {**s.cookies[actor], "Origin": ORIGIN, **scope(s, actor), MATCH: s.tag, VERSION: s.original}
    fields.update(replace or {})
    headers = [(k, v) for k, v in fields.items() if k not in omit]
    with TestClient(gateway.app, base_url=ORIGIN, root_path="/api") as client:
        response = client.post(f"{HISTORY}/{number}/restore{suffix}", headers=[*headers, *extra], content=body)
    if status is not None:
        assert response.status_code == status
    assert response.headers["cache-control"] == "no-store"
    if response.status_code != 200:
        assert set(response.json()) == {"detail"}
        assert not any(k.startswith("x-story-") or k == "etag" for k in response.headers)
        assert s.sources["owner"] not in response.text and "Intro" not in response.text
    return response


def test_preview_then_restore_keeps_publication_privacy_and_later_work(studio, request_mix):
    s = studio
    s.original = s.tag
    before = s.send("owner")
    owner = scope(s, "owner")
    chosen = {**owner, MATCH: s.original}
    name = {"name": "Original narrator", "previousName": ""}
    assert s.send("owner", "POST", HISTORY + "/1/name", name, chosen).status_code == 204
    revised = copy.deepcopy(s.doc)
    revised["project"].update(name="A new ending")
    revised["project"]["clips"][0].update(gain=0.75)
    later = s.send("owner", "PUT", URL, revised, {MATCH: s.tag})
    s.tag = later.headers["etag"]
    permit(s)
    published = request_mix("preview", "editor")
    approved = request_mix("approve", "editor", published)
    assert approved.json()["approved"]["version"] == s.tag
    draft_url = URL + "/drafts/voice"
    private = {}
    for who in ("owner", "editor"):
        saved = s.send(who, "PUT", draft_url, edit(who + " alternate"), scope(s, who))
        assert saved.status_code == 200
        private[who] = saved.json()["drafts"]
    permissions = s.send("owner", url=URL + "/permissions").json()
    preview = s.send("owner", "POST", HISTORY + "/1/play", headers=chosen)
    assert preview.status_code == 200 and preview.content != published.content
    result = restore(s)
    assert result.content == before.content
    assert result.headers["etag"] == '"3-' + hashlib.sha256(before.content).hexdigest() + '"'
    assert result.headers[VERSION] == s.original and result.headers["x-story-role"] == "owner"
    for feature in ("Live", "Edits", "Merge", "Append", "Activity", "Watch"):
        assert result.headers["X-Story-" + feature] == "1"
    assert s.send("owner", "POST", URL + "/mix", headers={**owner, MATCH: result.headers["etag"]}).content == preview.content
    assert s.send("listener", url=URL + "/mix/listen", headers=scope(s, "listener")).content == published.content
    assert request_mix("approval").json() == approved.json()
    assert s.send("owner", url=URL + "/permissions").json() == permissions
    for who in private:
        assert s.send(who, url=draft_url, headers=scope(s, who)).json() == {"drafts": private[who]}
    for who in ("editor", "viewer"):
        live = s.send(who, url=URL + "/live", headers={**scope(s, who), "X-Story-Since": s.tag})
        assert live.status_code == 200 and live.content == before.content
        assert live.headers["etag"] == result.headers["etag"] and live.headers["x-story-role"] == who
    assert s.send("listener").status_code == 403
    listed = s.send("owner", url=HISTORY, headers=owner)
    assert [(v["revision"], v["name"]) for v in listed.json()["versions"]] == [
        (3, None), (2, None), (1, "Original narrator"),
    ]
    assert "alternate" not in listed.text and "alternate" not in result.text
    # An ambiguous reply cannot create a second commit, even if both revisions sound the same.
    restore(s, status=409)
    again = restore(s, number=2, replace={MATCH: result.headers["etag"], VERSION: s.tag})
    assert again.content == later.content and again.headers["etag"].startswith('"4-')


@pytest.mark.parametrize("actor", ["editor", "viewer", "listener", "other"])
def test_only_owner_can_restore_even_after_delegating_approval(previous, actor):
    s = previous
    permit(s)
    restore(s, actor=actor, status=403)
    assert s.send("owner").headers["etag"] == s.tag


def test_scoped_session_schema_and_exact_request(previous):
    s = previous
    for header, status in (("Origin", 403), ("Cookie", 401), (ACCOUNT, 401), (PROJECT, 403), (MATCH, 428), (VERSION, 428)):
        restore(s, omit=[header], status=status)
    for key, value, status in ((ACCOUNT, s.ids["owner"], 401), (PROJECT, ID, 403), (MATCH, s.tag, 400),
                               (VERSION, s.original, 400), ("Range", "bytes=0-99", 400)):
        restore(s, extra=[(key, value)], status=status)
    for key, value, status in ((ACCOUNT, s.ids["other"], 401), (PROJECT, "elsewhere", 403),
                               ("Origin", "null", 403), (VERSION, "*", 400), (MATCH, "W/" + s.tag, 400)):
        restore(s, replace={key: value}, status=status)
    restore(s, number="01", status=400)
    restore(s, body=b"{}", status=400)
    restore(s, suffix="?version=1", status=400)
    assert s.send("owner").headers["etag"] == s.tag
    catalog.migrate(s.path, 17)
    restore(s, status=503)


def test_guard_both_versions_before_reading_recordings(previous, monkeypatch):
    s = previous
    monkeypatch.setattr(story_audio.Attachment, "verify", lambda *_: pytest.fail("unnecessary recording read"))
    restore(s, replace={MATCH: '"2-' + "0" * 64 + '"'}, status=409)
    restore(s, replace={VERSION: '"1-' + "0" * 64 + '"'}, status=409)
    restore(s, number=2, replace={VERSION: s.tag}, status=409)
    restore(s, number=3, status=404)
    assert s.send("owner").headers["etag"] == s.tag


@pytest.mark.parametrize("damage", ["missing", "swapped", "unpinned", "bad_link"])
def test_no_partial_write_on_failed_recording(previous, damage):
    s = previous
    wav = storage.audio_path(s.sources["owner"])
    if damage == "missing":
        wav.unlink()
    elif damage == "swapped":
        raw = wav.read_bytes()
        wav.write_bytes(raw[:-1] + bytes([raw[-1] ^ 1]))
    else:
        with catalog.connect(s.path) as db:
            db.execute("DELETE FROM recording_hashes" if damage == "unpinned" else "DELETE FROM version_audio")
    before = s.path.read_bytes()
    restore(s, status=503 if damage == "bad_link" else 422)
    assert s.path.read_bytes() == before


@pytest.mark.parametrize("change,status", [
    ("logout", 401), ("expired", 404), ("edit", 409), ("pin", 409), ("logout_and_missing", 401),
])
def test_authority_and_snapshot_checked_after_audio_work(previous, monkeypatch, change, status):
    s = previous
    real = story_audio.Attachment.verify
    checked = []

    def check(source):
        result = real(source)
        checked.append(source.source)
        if change == "expired":
            monkeypatch.setattr(versions, "time", SimpleNamespace(time=lambda: 9_000_000_000))
        elif change == "edit":
            new = copy.deepcopy(s.next)
            new["project"]["tracks"][0]["name"] = "Last-minute change"
            assert s.send("editor", "PUT", URL, new, {MATCH: s.tag}).status_code == 200
        else:
            with catalog.connect(s.path) as db:
                if change == "pin":
                    db.execute("UPDATE recording_hashes SET sha256=?", ("0" * 64,))
                else:
                    db.execute("DELETE FROM sessions WHERE account_id=?", (s.ids["owner"],))
            if change == "logout_and_missing":
                raise FileNotFoundError
        return result

    monkeypatch.setattr(story_audio.Attachment, "verify", check)
    restore(s, status=status)
    assert checked == [s.sources["owner"]]
    current = s.send("viewer")
    assert current.json()["project"]["clips"] == []
    assert current.json()["project"]["tracks"][0]["name"] == ("Last-minute change" if change == "edit" else "Theme")


def test_two_owner_tabs_have_one_winner(previous, monkeypatch):
    s = previous
    real = story_audio.Attachment.verify
    ready = Barrier(2)

    def crossed(source):
        result = real(source)
        ready.wait(timeout=10)
        return result

    monkeypatch.setattr(story_audio.Attachment, "verify", crossed)
    with ThreadPoolExecutor(max_workers=2) as pool:
        replies = [pool.submit(restore, s, status=None) for _ in range(2)]
    # Inspect both actual responses without assuming a particular winner.
    assert sorted(reply.result().status_code for reply in replies) == [200, 409]
    assert s.send("owner").headers["etag"].startswith('"3-')


def test_failure_after_link_replacement_is_atomic(previous, monkeypatch):
    s = previous
    original = sqlite3.connect

    def interrupted(*args, **kwargs):
        db = original(*args, **kwargs)
        db.set_authorizer(lambda op, table, *_: sqlite3.SQLITE_DENY
                          if op == sqlite3.SQLITE_UPDATE and table == "story_documents" else sqlite3.SQLITE_OK)
        return db

    before = s.path.read_bytes()
    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", interrupted)
        restore(s, status=503)
    assert s.path.read_bytes() == before
    assert restore(s).content == s.original_bytes
