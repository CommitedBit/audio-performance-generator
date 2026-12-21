"""Only authorized editors on the same saved revision can share transient movement."""
from __future__ import annotations

import hashlib
import json
import secrets
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from test_story_documents import ID, ORIGIN, URL
from test_story_documents import studio as studio

from app import catalog, gateway, story_format

VISIT = "11111111-aaaa-4aaa-8aaa-111111111111"
HERE = {"visit": VISIT, "seq": "1", "state": "here"}
PREVIEW = {**HERE, "state": "preview", "clipId": "clip-1", "start": "4.25", "duration": "0.5"}
MOVE = {"name": "Editor Display", "clipId": "clip-1", "start": 4.25, "duration": 0.5}
ACCOUNT, PROJECT, MATCH = "X-Story-Account", "X-Story-Project", "If-Match"


@pytest.fixture
def activity(studio):
    s = studio
    s.tag = s.create()[MATCH]
    with catalog.connect(s.path) as db:
        db.execute("UPDATE accounts SET name=? WHERE id=?", (MOVE["name"], s.ids["editor"]))
    with TestClient(gateway.app, base_url=ORIGIN, root_path="/api") as client:
        def post(actor="owner", fields=HERE, *, status=200, omit=(), extra=(), tag=None, project=ID, query="", raw=None):
            headers = {"Origin": ORIGIN, **s.cookies[actor], ACCOUNT: s.ids[actor], PROJECT: project, MATCH: tag or s.tag}
            response = client.post(f"/api/v1/projects/{project}/activity{query}", headers=[
                *((k, v) for k, v in headers.items() if k not in omit), *extra,
            ], json=fields if raw is None else None, content=raw)
            assert response.status_code == status
            assert response.headers["Cache-Control"] == "no-store"
            if status == 200:
                assert response.json().keys() == {"peers"}
                return response.json()["peers"]
            assert all(x not in response.text for x in (MOVE["name"], VISIT, "hidden", "Intro"))
        yield post


def test_movement_is_ephemeral_and_account_scoped(studio, activity):
    s = studio
    opened = s.send("owner")
    assert opened.headers["X-Story-Activity"] == "1"
    live = s.send("editor", url=URL+"/live", headers={
        ACCOUNT: s.ids["editor"], PROJECT: ID, "X-Story-Since": '"0-' + "0"*64 + '"',
    })
    assert live.status_code == 200 and live.headers["X-Story-Activity"] == "1"
    before = s.path.read_bytes()
    assert activity("editor", PREVIEW) == []
    assert activity() == [MOVE]
    assert activity("editor", {**HERE, "seq": "2"}) == [{"name": "owner"}]
    assert activity() == [{"name": MOVE["name"]}]
    assert activity("editor", {**HERE, "seq": "3", "state": "leave"}) == [{"name": "owner"}]
    assert activity() == []
    assert s.path.read_bytes() == before
    assert s.send("owner").content == opened.content


def test_activity_authority_and_exact_headers(studio, activity):
    for actor in ("viewer", "listener", "other"):
        activity(actor, status=403)
    activity(omit=["Cookie"], extra=[("X-API-Key", "service-only")], status=401)
    activity(query="?secret=hidden", status=400)
    for field, value, missing, invalid in [
        ("Origin", ORIGIN, 403, 403), (ACCOUNT, studio.ids["owner"], 401, 401),
        (PROJECT, ID, 403, 403), (MATCH, studio.tag, 428, 412),
    ]:
        activity(omit=[field], status=missing)
        activity(extra=[(field, value)], status=invalid)
        activity(omit=[field], extra=[(field, "hidden")], status=invalid)
    for tag in ("*", "W/"+studio.tag, studio.tag+", "+studio.tag, '"1-' + "0"*64 + '"'):
        activity(tag=tag, status=412)
    assert activity("editor") == []


def test_only_strict_activity_fields_for_a_shared_clip(activity):
    for change in (
        {"state": "here"}, {"state": "leave"}, {"state": "typing"}, {"draft": "hidden"},
        {"visit": VISIT.upper()}, {"visit": VISIT.replace("-4aaa-", "-1aaa-")}, {"visit": "hidden"},
        {"seq": 1}, {"seq": "0"}, {"seq": "01"}, {"seq": "9007199254740992"},
        {"start": "-1"}, {"start": " 1"}, {"start": "NaN"}, {"start": "1e309"},
        {"start": "1e308", "duration": "1e308"}, {"duration": "0"}, {"duration": 1},
        {"clipId": "hidden"},
    ):
        activity("editor", {**PREVIEW, **change}, status=400)
    for key in PREVIEW:
        activity("editor", {k: v for k, v in PREVIEW.items() if k != key}, status=400)
    activity(raw=b'{"seq":"1","seq":"2"}', extra=[("Content-Type", "application/json")], status=400)
    activity(raw=json.dumps({**PREVIEW, "clipId": "\ud800"}).encode(),
             extra=[("Content-Type", "application/json")], status=400)
    assert activity() == []
    activity("editor", {**PREVIEW, "start": "2e-7"})
    assert activity() == [{**MOVE, "start": 2e-7}]


def test_visit_sequence_and_other_tabs(activity):
    tab = str(uuid4())
    activity("editor", {**PREVIEW, "seq": "9"})
    activity("editor", {**HERE, "visit": tab})
    assert activity() == [MOVE]
    activity("editor", {**HERE, "seq": "10", "state": "leave"})
    for seq in ("9", "10"):
        activity("editor", {**PREVIEW, "seq": seq})
    assert activity() == [{"name": MOVE["name"]}]
    activity("editor", {**HERE, "visit": tab, "seq": "2", "state": "leave"})
    assert activity() == []


def test_stale_visits_never_renew(activity, monkeypatch):
    from app import activity as memory

    now = 100
    monkeypatch.setattr(memory, "monotonic", lambda: now)
    activity("editor", PREVIEW)
    now += 2.99
    assert activity() == [MOVE]
    activity("editor", PREVIEW)
    now = 103
    assert activity() == []
    activity("editor", PREVIEW)
    assert activity() == []
    activity("editor", {**HERE, "seq": "2"})
    assert activity() == [{"name": MOVE["name"]}]


@pytest.mark.parametrize("change", ["logout", "expire", "demote", "restore", "revision"])
def test_stale_peers_disappear_before_delivery(studio, activity, change):
    s = studio
    activity("editor", PREVIEW)
    assert activity() == [MOVE]
    if change == "logout":
        assert s.send("editor", "DELETE", "/api/v1/session").status_code == 204
        activity("editor", status=401)
    if change == "expire":
        with catalog.connect(s.path) as db:
            db.execute("UPDATE sessions SET expires_at=0 WHERE account_id=?", (s.ids["editor"],))
    if change == "demote":
        with catalog.connect(s.path) as db:
            db.execute("UPDATE memberships SET role='viewer' WHERE account_id=?", (s.ids["editor"],))
    if change == "restore":
        for old, new in [("editor", "viewer"), ("viewer", "editor")]:
            assert s.send("owner", "POST", URL+"/members", {
                "accountId": s.ids["editor"], "previousRole": old, "role": new,
            }).status_code == 200
    if change == "revision":
        s.doc["project"]["clips"][0]["gain"] = 0.4
        saved = s.send("owner", "PUT", URL, s.doc, {MATCH: s.tag})
        assert saved.status_code == 200
        activity("editor", {**PREVIEW, "seq": "2"}, status=412)
        s.tag = saved.headers["etag"]
    assert activity() == []


def test_session_and_story_isolation(studio, activity):
    s = studio
    activity("editor", PREVIEW)
    fresh = secrets.token_urlsafe(32)
    with catalog.connect(s.path) as db:
        db.execute("INSERT INTO sessions SELECT ?, account_id, expires_at FROM sessions WHERE account_id=?",
                   (hashlib.sha256(fresh.encode()).digest(), s.ids["editor"]))
    original = s.cookies["editor"]
    s.cookies["editor"] = {"Cookie": "__Host-story=" + fresh}
    assert activity("editor", HERE) == []
    assert activity() == [MOVE]
    s.cookies["editor"] = original
    s.send("editor", "DELETE", "/api/v1/session")
    assert activity() == [{"name": MOVE["name"]}]
    s.doc["project"]["id"] = "another"
    other = s.send("owner", "POST", URL.removesuffix("/"+ID), s.doc)
    assert other.status_code == 201 and activity(project="another", tag=other.headers["etag"]) == []
    assert activity() == [{"name": MOVE["name"]}]


def test_reordered_concurrent_requests(activity):
    def update(seq):
        activity("editor", {**PREVIEW, "seq": str(seq), "start": str(seq)})
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(update, [4, 6, 5, 8, 9, 12, 10, 11, 3, 7, 1, 2]))
    assert activity() == [{**MOVE, "start": 12}]


@pytest.mark.parametrize("studio", [{"target": 15}], indirect=True)
def test_older_catalog_unsupported(studio, activity):
    assert "X-Story-Activity" not in studio.send("owner").headers
    activity(status=503)


def test_busy_room_preserves_existing_visits_and_reclaims_idle_slots(activity, monkeypatch):
    from app import activity as memory

    now = 500
    monkeypatch.setattr(memory, "monotonic", lambda: now)
    monkeypatch.setattr(memory, "_visits", {})
    monkeypatch.setattr(memory, "_LIMIT", 2)
    activity("editor", PREVIEW)
    assert activity() == [MOVE]
    tab = {**HERE, "visit": str(uuid4())}
    activity("editor", tab, status=503)
    assert activity() == [MOVE]
    now += 61
    assert activity("editor", tab) == []


@pytest.mark.parametrize("rollback", [False, True])
def test_only_a_committed_demotion_hides_a_racing_visit(studio, activity, monkeypatch, rollback):
    s = studio
    activity("editor", PREVIEW)
    assert activity() == [MOVE]
    connect = catalog.connect
    raced = []

    @contextmanager
    def at_commit(path, **options):
        with connect(path, **options) as db:
            yield db
            if db.total_changes:
                raced.append(True)
                if rollback:
                    # Fail COMMIT itself, after a successful membership update.
                    db.execute("PRAGMA defer_foreign_keys=ON")
                    db.execute("INSERT INTO devices VALUES ('test-device','absent-account')")
                else:
                    # This reader still sees the old membership and can announce
                    # a fresh drag until the membership transaction commits.
                    activity("editor", {**PREVIEW, "seq": "2"})

    monkeypatch.setattr(catalog, "connect", at_commit)
    changed = s.send("owner", "POST", URL + "/members", {
        "accountId": s.ids["editor"], "previousRole": "editor", "role": "viewer",
    })
    assert raced == [True]
    assert changed.status_code == (403 if rollback else 200)
    if not rollback:
        # Restore via a separate connection without a gateway promotion hook.
        with connect(s.path) as db:
            db.execute("UPDATE memberships SET role='editor' WHERE account_id=?", (s.ids["editor"],))
    assert activity() == ([MOVE] if rollback else [])


def test_idle_heartbeats_check_digest_without_decoding_saved_clips(studio, activity, monkeypatch):
    decoded = []
    decode = story_format.decode

    def spy(raw):
        decoded.append(True)
        return decode(raw)

    monkeypatch.setattr(story_format, "decode", spy)
    activity()
    activity("editor", {**HERE, "state": "leave"})
    assert not decoded
