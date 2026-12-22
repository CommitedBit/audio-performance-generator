"""A stale gesture can cross proven independent changes, never an unknown revision."""
from __future__ import annotations

import copy
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from test_story_documents import EDIT, NEXT, ORIGIN, SCOPED, URL, submit
from test_story_documents import studio as studio

from app import catalog, gateway, story_documents

BASE = "X-Story-Base"
MOVE = dict(EDIT, editId=NEXT, kind="move", before=0.25, after=14)


def gesture(kind="gain", before=0.375, after=0.4, **fields):
    return dict(EDIT, editId=str(uuid4()), kind=kind, before=before, after=after, **fields)


def send(s, tag, edit, actor="editor", status=200, **headers):
    result = submit(s, {BASE: tag}, edit, actor, **headers)
    assert result.status_code == status
    if status == 200:
        assert result.headers[BASE] == tag
        assert result.headers["X-Story-Edit-Id"] == edit["editId"]
        assert result.headers["X-Story-Edit-Revision"].isdigit()
    else:
        assert BASE not in result.headers and "ETag" not in result.headers and "Intro" not in result.text
    return result


@pytest.mark.parametrize("first,second", [(MOVE, EDIT), (EDIT, MOVE)])
@pytest.mark.parametrize("actor", ["owner", "editor"])
def test_both_orders_and_lost_reply(studio, first, second, actor):
    s = studio
    tag = s.create()["If-Match"]
    assert s.send("owner").headers["X-Story-Merge"] == "1"
    a = send(s, tag, first)
    b = send(s, tag, second, actor)
    assert b.headers["X-Story-Edit-Revision"] == "3"
    expected = copy.deepcopy(s.doc)
    expected["project"]["clips"][0].update(start=14, duration=0.625)
    assert b.json() == s.send("viewer").json() == expected
    live = s.send("owner", url=URL+"/live", headers={
        **SCOPED, "X-Story-Account": s.ids["owner"], "X-Story-Since": tag,
    })
    assert live.headers["X-Story-Merge"] == "1" and live.content == b.content
    later = send(s, b.headers["ETag"], gesture(baseRevision=3))
    for who, edit, revision in [("editor", first, "2"), (actor, second, "3")]:
        replay = send(s, tag, edit, who)
        assert replay.headers["X-Story-Edit-Revision"] == revision
        assert replay.content == later.content and replay.headers["ETag"] == later.headers["ETag"]
    send(s, a.headers["ETag"], second, actor, 409)
    send(s, tag, dict(second, after=0.45), actor, 409)
    with catalog.connect(s.path) as db:
        receipts = db.execute("SELECT * FROM timeline_edits ORDER BY revision").fetchall()
        assert [r["revision"] for r in receipts] == [2, 3, 4]
        assert [r["parent_etag"] for r in receipts] == [tag, tag, b.headers["ETag"]]
        assert [r[0] for r in db.execute("SELECT body FROM story_versions ORDER BY revision")][1:] == [
            a.content, b.content,
        ]
        assert db.execute("SELECT COUNT(*) FROM version_audio").fetchone()[0] == 3
        db.execute("DELETE FROM memberships WHERE role='editor'")
    send(s, tag, first, status=403)


def test_opt_in_is_exact_and_legacy_stays_strict(studio):
    s = studio
    match = s.create()
    tag = match["If-Match"]
    for malformed in ("*", "W/"+tag, tag+", "+tag, '"1-' + "0"*64 + '"', '"0-' + "0"*64 + '"'):
        send(s, malformed, MOVE, status=412)
    assert submit(s, {**match, BASE: tag}, MOVE).status_code == 412
    headers = {**s.cookies["editor"], "Origin": ORIGIN, **SCOPED, "X-Story-Account": s.ids["editor"]}
    with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
        r = client.post(URL + "/edits", headers=[*headers.items(), (BASE, tag), (BASE, tag)], json=MOVE)
        assert r.status_code == 412
    for key, status in [("X-Story-Project", 403), ("X-Story-Account", 401), ("Origin", 403)]:
        assert submit(s, {BASE: tag}, MOVE, **{key: "wrong"}).status_code == status
    send(s, tag, MOVE, "viewer", 403)
    legacy = submit(s, match)
    assert legacy.status_code == 200 and BASE not in legacy.headers
    assert submit(s, match, MOVE).status_code == 412
    send(s, '"1-' + "0"*64 + '"', MOVE, status=412)
    send(s, tag, dict(MOVE, baseRevision=2), status=412)
    send(s, tag, MOVE)


@pytest.mark.parametrize("other", [
    gesture("move", 0.25, 18), gesture("trimStart", 0.125, 0.25), gesture("trimEnd", 0.875, 0.7), gesture(),
])
def test_inventing_a_new_before_cannot_bypass_a_conflict(studio, other):
    s = studio
    tag = s.create()["If-Match"]
    saved = send(s, tag, other, "owner")
    fields = {"move": "start", "trimStart": "offset", "trimEnd": "duration", "gain": "gain"}
    # Supplying today's value as "before" cannot erase a same-field race.
    edit = gesture(other["kind"], saved.json()["project"]["clips"][0][fields[other["kind"]]], 0.3)
    send(s, tag, edit, status=412)
    assert s.send("owner").content == saved.content


def check_returned_move(s, parent):
    before = s.path.read_bytes()
    reply = submit(s, {BASE: parent}, gesture("move", 0.25, 18))
    assert reply.status_code == 412 and reply.headers.get("X-Story-Conflict") == "move-return"
    assert reply.headers[BASE] == parent and "X-Story-Edit-Revision" not in reply.headers
    assert reply.content == s.send("editor").content and s.path.read_bytes() == before


def test_receipts_detect_aba_and_whole_document_gaps(studio):
    s = studio
    tag = s.create()["If-Match"]
    a = send(s, tag, MOVE, "owner")
    b = send(s, a.headers["etag"], gesture("move", 14, 0.25, baseRevision=2), "owner")
    assert b.json() == s.doc
    check_returned_move(s, tag)
    whole = s.send("owner", "PUT", URL, b.json(), {"If-Match": b.headers["etag"]})
    assert whole.status_code == 200
    send(s, b.headers["etag"], dict(EDIT, baseRevision=3), status=412)
    assert s.send("owner").headers["etag"] == whole.headers["etag"]


@pytest.mark.parametrize("actor", ["owner", "editor"])
@pytest.mark.parametrize("later_move", [False, True])
def test_queued_move_compares_before_an_independent_merged_receipt(studio, actor, later_move):
    s = studio
    tag = s.create()["If-Match"]
    send(s, tag, MOVE, actor)
    parent = send(s, tag, gesture()).headers["etag"]
    if later_move:
        send(s, parent, gesture("move", 14, 16, baseRevision=3), actor)
    current = s.send("editor")
    edit = gesture("move", 0.25, 18)
    before = s.path.read_bytes()
    response = submit(s, {BASE: parent, "X-Story-Recover": "1"}, edit, "editor")
    assert response.status_code == 412
    assert response.headers.get("X-Story-Conflict") == "move"
    assert response.headers[BASE] == parent
    assert response.headers["X-Story-Edit-Id"] == edit["editId"]
    assert response.headers["etag"] == current.headers["etag"]
    assert response.content == current.content
    assert response.json()["project"]["clips"][0]["start"] == (16 if later_move else 14)
    assert s.path.read_bytes() == before
    # A supplied value from the later snapshot is not the user's starting point.
    send(s, parent, gesture("move", 14, 18), status=412)


def test_queued_move_starts_after_own_moves_but_before_remote_moves(studio):
    s = studio
    tag = s.create()["If-Match"]
    first = send(s, tag, MOVE).headers["etag"]
    send(s, first, gesture("move", 14, 16, baseRevision=2), "owner")
    parent = send(s, first, gesture()).headers["etag"]
    response = submit(s, {BASE: parent}, gesture("move", 14, 18), "editor")
    assert response.status_code == 412
    assert response.headers.get("X-Story-Conflict") == "move"
    assert response.json()["project"]["clips"][0]["start"] == 16
    send(s, parent, gesture("move", 0.25, 18), status=412)


def test_queued_move_compares_an_intervening_round_trip(studio):
    s = studio
    tag = s.create()["If-Match"]
    other = send(s, tag, MOVE, "owner")
    send(s, other.headers["etag"], gesture("move", 14, 0.25, baseRevision=2), "owner")
    parent = send(s, tag, gesture()).headers["etag"]
    check_returned_move(s, parent)


def test_queued_after_acknowledgment_requires_own_receipt_and_compatible_prefix(studio):
    s = studio
    tag = s.create()["If-Match"]
    other = send(s, tag, EDIT, "owner")
    send(s, other.headers["etag"], MOVE, status=412)
    ack = send(s, tag, MOVE)
    # This gain began at revision 1 while our move was awaiting its merged reply.
    gain = send(s, ack.headers["etag"], gesture())
    assert gain.json()["project"]["clips"][0]["gain"] == 0.4
    send(s, ack.headers["etag"], gesture("trimEnd", 0.625, 0.5), status=412)
    send(s, ack.headers["etag"], gesture("move", 14, 16, baseRevision=4), status=412)
    send(s, tag, gesture("fadeIn", 0, 0.2), status=412)
    send(s, tag, gesture("move", 3, 8, clipId="clip-2"))
    assert s.send("editor").json()["project"]["clips"][1]["start"] == 8


@pytest.mark.parametrize("damage", ["missing-body", "wrong-base", "wrong-intermediate", "no-receipt",
                                    "intent", "parent", "parent-blob", "changed-id"])
def test_untrusted_history_never_authorizes_a_merge(studio, damage):
    s = studio
    tag = s.create()["If-Match"]
    a = send(s, tag, MOVE, "owner")
    b = send(s, a.headers["etag"], gesture(baseRevision=2), "owner")
    with catalog.connect(s.path) as db:
        if damage == "missing-body":
            db.execute("DELETE FROM version_audio WHERE revision=1")
            db.execute("DELETE FROM story_versions WHERE revision=1")
        if damage in ("wrong-base", "wrong-intermediate"):
            revision = 1 if damage == "wrong-base" else 2
            db.execute("UPDATE story_versions SET body=? WHERE revision=?", (b.content, revision))
        if damage == "no-receipt":
            db.execute("DELETE FROM timeline_edits WHERE revision=2")
        if damage == "intent":
            mutated = json.dumps(dict(MOVE, after=9.0), sort_keys=True, separators=(",", ":")).encode()
            db.execute("UPDATE timeline_edits SET intent=? WHERE revision=2", (mutated,))
        if damage == "parent":
            db.execute("UPDATE timeline_edits SET parent_etag=? WHERE revision=2", (a.headers["etag"],))
        if damage == "parent-blob":
            db.execute("UPDATE timeline_edits SET parent_etag=? WHERE revision=2", (tag.encode(),))
        if damage == "changed-id":
            db.execute("UPDATE timeline_edits SET edit_id=? WHERE revision=2", (str(uuid4()),))
    before = s.path.read_bytes()
    send(s, tag, EDIT, status=412)
    assert s.path.read_bytes() == before


def test_merge_rolls_back_with_receipt_and_serializes_retry(studio, monkeypatch):
    s = studio
    tag = s.create()["If-Match"]
    send(s, tag, EDIT, "owner")
    before = s.path.read_bytes()
    connect = catalog.connect

    @contextmanager
    def fail_receipt(path):
        with connect(path) as db:
            db.execute("CREATE TEMP TRIGGER fail_edit BEFORE INSERT ON timeline_edits "
                       "BEGIN SELECT RAISE(ABORT, 'failed'); END")
            yield db

    with monkeypatch.context() as broken:
        broken.setattr(catalog, "connect", fail_receipt)
        send(s, tag, MOVE, status=403)
    assert s.path.read_bytes() == before
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: send(s, tag, MOVE), range(4)))
    assert {r.headers["X-Story-Edit-Revision"] for r in results} == {"3"}
    assert len({r.content for r in results}) == 1


@pytest.mark.parametrize("studio", [{"target": 15}], indirect=True)
def test_merge_needs_active_receipts(studio):
    tag = studio.create()["If-Match"]
    assert "X-Story-Merge" not in studio.send("owner").headers
    send(studio, tag, MOVE, status=503)


def test_rejected_merge_releases_partially_read_history(studio):
    s = studio
    tag = s.create()["If-Match"]
    send(s, tag, MOVE)
    send(s, tag, EDIT)
    # Middleware or telemetry can retain the exception past the response.
    # A live SQLite cursor there must not block the next writer.
    with pytest.raises(story_documents.StaleRevision) as rejected, catalog.connect(s.path) as db:
        story_documents.commit_edit(db, s.ids["owner"], EDIT["projectId"],
                                    gesture("move", 0.25, 17), [tag], merge=True)
    with closing(sqlite3.connect(s.path, timeout=0)) as db, db:
        db.execute("BEGIN EXCLUSIVE")
    assert rejected.value is not None
