"""Private variants remain accessible only to the author with current editing rights."""
from __future__ import annotations

import hashlib
import json
import re
import secrets
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app import catalog, gateway, records, story_documents

ORIGIN = "https://story.test"
SETTINGS = {"model": "test-only", "voice": "", "seconds": None}


def edit(text="private draft", *, base=None, **overrides):
    return {
        "id": base["id"] if base else None, "revision": base["revision"] if base else 0,
        "requestId": str(uuid4()), "text": text, "settings": SETTINGS, **overrides,
    }


@pytest.fixture
def drafts(tmp_path, monkeypatch):
    path = tmp_path / "private.db"
    monkeypatch.setenv("STORY_CATALOG", str(path))
    monkeypatch.setenv("STORY_ORIGIN", ORIGIN)
    monkeypatch.setenv("API_KEY", "internal")
    catalog.migrate(path, target=11)
    owners, cookies = {}, {}
    with catalog.connect(path) as db:
        for who in ("owner", "editor", "viewer", "listener", "admin"):
            uid = owners[who] = records.create_account(db, who, kind="guest" if who == "editor" else "full")
            db.execute("INSERT INTO credentials VALUES (?,?,?,?,?)", (uid, who, b"", b"", who == "admin"))
        for who, uid in {**owners, "tablet": owners["editor"]}.items():
            token = secrets.token_urlsafe(32)
            cookies[who] = "__Host-story=" + token
            db.execute("INSERT INTO sessions VALUES (?,?,?)",
                       (hashlib.sha256(token.encode()).digest(), uid, int(time.time()) + 600))
        for name in ("scene", "elsewhere"):
            story = {"id": name, "name": name, "tracks": [{"id": "t", "type": "voice", "name": "A"}], "clips": []}
            doc = {"schemaVersion": 1, "project": story}
            _, tag = story_documents.save(db, owners["owner"], doc, None, None)
            story["tracks"][0]["name"] = "B"
            story_documents.save(db, owners["owner"], doc, name, tag)
            for role in ("editor", "viewer", "listener"):
                db.execute("INSERT INTO memberships VALUES (?,?,?)", (name, owners[role], role))
    catalog.migrate(path)

    def send(data=None, *, who="editor", kind="voice", project="scene", headers=None, raw=None, status=200):
        url = f"/api/v1/projects/{project}/drafts/{kind}"
        auth = {"Origin": ORIGIN, "Cookie": cookies.get(who, ""), **(headers or {})}
        with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
            method = "GET" if raw is None and data is None else "PUT"
            result = client.request(method, url, json=data, content=raw, headers=auth)
        assert result.status_code == status
        assert result.headers["cache-control"] == "no-store"
        if status != 200:
            assert "private draft" not in result.text
        return result.json()

    return SimpleNamespace(path=path, send=send, ids=owners)


def shared(path):
    tables = ("projects", "project_activity", "story_documents", "story_versions", "project_audio",
              "version_audio", "media", "private_takes", "media_relays")
    with catalog.connect(path) as db:
        return {name: list(map(tuple, db.execute(f"SELECT * FROM {name}"))) for name in tables}


def test_private_scope_settings_and_shared_story_unchanged(drafts, monkeypatch):
    s = drafts
    before = shared(s.path)
    monkeypatch.setattr(gateway, "_discover", lambda: pytest.fail("draft requested generation"))
    assert s.send() == {"drafts": []}
    text = "  \n🦊\t" + "音" * 9995
    assert len(text) == 10000
    settings = {"model": "", "voice": "a" * 128, "seconds": 600}
    body = edit(text, settings=settings)
    response = s.send(body)
    saved = response["savedId"]
    assert re.fullmatch("[A-Za-z0-9_-]{1,64}", saved)
    personal = {"id": saved, "revision": 1, "text": text, "settings": settings}
    assert response == {"savedId": saved, "savedRevision": 1, "drafts": [personal]}
    assert s.send(who="tablet") == {"drafts": [personal]}
    for scope in ({"who": "owner"}, {"kind": "music"}, {"kind": "sfx"}, {"project": "elsewhere"}):
        assert s.send(**scope) == {"drafts": []}
        s.send(edit(base=personal), status=409, **scope)
        written = s.send({**body, "text": "another"}, **scope)
        assert written["savedId"] != saved
        assert [d["text"] for d in written["drafts"]] == ["another"]
    assert s.send() == {"drafts": [personal]}
    assert shared(s.path) == before


def test_auth_and_role_revocation_also_block_replays(drafts):
    s = drafts
    body = edit()
    reply = s.send(body)
    for refused in (None, body):
        s.send(refused, who="none", headers={"X-API-Key": "internal"}, status=401)
        s.send(refused, headers={"X-Story-Account": s.ids["owner"]}, status=401)
        s.send(refused, headers={"Origin": "https://other.test"}, status=403)
        s.send(refused, project="missing", status=403)
        for denied in ("viewer", "listener", "admin"):
            s.send(refused, who=denied, status=403)
    with catalog.connect(s.path) as db:
        db.execute("UPDATE memberships SET role='viewer' WHERE account_id=?", (s.ids["editor"],))
    s.send(status=403)
    s.send(body, status=403)
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM memberships WHERE account_id=?", (s.ids["editor"],))
    s.send(who="tablet", status=403)
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO memberships VALUES ('scene',?,'editor')", (s.ids["editor"],))
    assert s.send(body) == reply


def test_retries_keep_original_ack_and_never_reapply_old_words(drafts):
    s = drafts
    start = edit()
    original = s.send(start)
    first = original["drafts"][0]
    second = s.send(edit("new", base=first, settings={**SETTINGS, "seconds": 1}))
    assert second["savedId"] == first["id"] and second["savedRevision"] == 2
    latest = second["drafts"][0]
    assert latest["text"] == "new" and latest["settings"]["seconds"] == 1
    fork = edit("different", base=first)
    branch = s.send(fork)
    assert branch["savedId"] != first["id"] and branch["savedRevision"] == 1
    assert branch["drafts"][1:] == [latest] and branch["drafts"][0]["text"] == "different"
    third = s.send(edit("", base=latest))
    assert third["savedRevision"] == 3 and third["drafts"][0]["text"] == ""
    assert s.send(dict(reversed(list(start.items())))) == {**original, "drafts": third["drafts"]}
    assert s.send(fork) == {**branch, "drafts": third["drafts"]}
    for changed in ({"text": "other"}, {"settings": SETTINGS | {"voice": "other"}}, {"id": first["id"], "revision": 1}):
        s.send({**start, **changed}, status=409)
    s.send(edit(base=first, revision=4), status=409)
    assert s.send() == {"drafts": third["drafts"]}


@pytest.mark.parametrize("retry", [True, False])
def test_independent_concurrent_sessions(drafts, retry):
    s = drafts
    seed = s.send(edit())["drafts"][0]
    left = edit("laptop", base=seed)
    right = left if retry else edit("tablet", base=seed)
    gate = threading.Barrier(2)

    def write(who, payload):
        gate.wait(timeout=5)
        return s.send(payload, who=who)

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(write, ["editor", "tablet"], [left, right]))
    current = s.send()["drafts"]
    if retry:
        assert results[0] == results[1]
        assert len(current) == 1 and current[0]["revision"] == 2
    else:
        assert {d["text"] for d in current} == {"laptop", "tablet"}
        assert [d["revision"] for d in current] == [1, 2]
        assert {r["savedId"] for r in results} == {d["id"] for d in current}


def test_parked_drafts_and_acks_are_restored(drafts):
    s = drafts
    payload = edit()
    saved = s.send(payload)
    catalog.migrate(s.path, target=11)
    s.send(status=503)
    s.send(payload, status=503)
    catalog.migrate(s.path)
    assert s.send(payload, who="tablet") == saved
    catalog.migrate(s.path, target=0)
    catalog.migrate(s.path)
    s.send(status=401)
    with catalog.connect(s.path) as db:
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        assert db.execute("SELECT count(*) FROM drafts").fetchone()[0] == 1
        assert db.execute("SELECT count(*) FROM draft_requests").fetchone()[0] == 1


def test_receipt_failure_cannot_commit_the_edit(drafts, monkeypatch):
    s = drafts
    prior = s.send(edit())["drafts"][0]
    update = edit("changed", base=prior)
    connect = sqlite3.connect

    def interrupt(*args, **kwargs):
        db = connect(*args, **kwargs)
        db.set_authorizer(lambda action, table, *_: sqlite3.SQLITE_DENY
                          if action == sqlite3.SQLITE_INSERT and table == "draft_requests" else sqlite3.SQLITE_OK)
        return db

    with monkeypatch.context() as patch:
        patch.setattr(sqlite3, "connect", interrupt)
        s.send(update, status=503)
    assert s.send() == {"drafts": [prior]}
    assert s.send(update)["savedRevision"] == 2


def test_strict_fields_and_json(drafts):
    s = drafts
    for overrides in (
        {"text": "🦊" * 10001}, {"text": None}, {"id": "x"}, {"id": "bad!", "revision": 1},
        {"revision": 1}, {"revision": False}, {"requestId": "not-a-uuid"}, {"account": "owner"},
        {"settings": None}, {"settings": {"model": "", "voice": ""}},
        *({"settings": {**SETTINGS, **change}} for change in (
            {"model": "m" * 129}, {"model": 0}, {"voice": "v" * 129}, {"voice": None},
            {"seconds": 0}, {"seconds": 601}, {"seconds": True}, {"seconds": 1.5}, {"extra": ""},
        )),
    ):
        s.send(edit(**overrides), status=400)
    s.send({}, status=400)
    s.send(edit(), kind="unknown", status=400)
    raw = json.dumps(edit())
    s.send(raw=raw, status=415)
    for malformed in (raw.replace('"seconds": null', '"seconds": null,"seconds":1'),
                      raw.replace("private draft", r"\ud800"), raw.replace("null", "NaN")):
        s.send(raw=malformed, headers={"Content-Type": "application/json"}, status=400)
    assert s.send() == {"drafts": []}


def test_escaped_unicode_limit_and_invalid_strings_before_storage(drafts, monkeypatch):
    s = drafts
    content = {"Content-Type": "application/json"}
    body = edit("🦊" * 10000, settings={"model": "音" * 128, "voice": "🦊" * 128, "seconds": 1})
    escaped = json.dumps(body, ensure_ascii=True)
    assert len(escaped) > 120000
    saved = s.send(raw=escaped, headers=content)
    assert saved["drafts"][0]["text"] == body["text"]
    assert saved["drafts"][0]["settings"] == body["settings"]
    connect = sqlite3.connect
    attempted = []

    def watch(*args, **kwargs):
        db = connect(*args, **kwargs)

        def authorize(action, table, *_):
            if action in (sqlite3.SQLITE_INSERT, sqlite3.SQLITE_UPDATE) and table in ("drafts", "draft_requests"):
                attempted.append(table)
            return sqlite3.SQLITE_OK

        db.set_authorizer(authorize)
        return db

    monkeypatch.setattr(sqlite3, "connect", watch)
    for bad in ("\0", "\udfff"):
        for field in ("model", "voice", "text"):
            data = edit()
            data["settings"] = SETTINGS.copy()
            target = data if field == "text" else data["settings"]
            target[field] = "private draft" + bad
            s.send(raw=json.dumps(data, ensure_ascii=True), headers=content, status=400)
    assert attempted == []
    assert s.send() == {"drafts": saved["drafts"]}
