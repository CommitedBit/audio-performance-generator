"""A lost reply can prove which version saved a gesture without returning an obsolete story."""
from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient
from test_edit_merge import BASE, MOVE, gesture, send
from test_story_documents import EDIT, ORIGIN, SCOPED, URL, submit
from test_story_documents import studio as studio

from app import catalog, gateway

RECOVER = "X-Story-Recover"
COMMITTED = "X-Story-Committed-ETag"


def recover(s, base, edit, status=200, **headers):
    reply = submit(s, {BASE: base, RECOVER: "1"}, edit, **headers)
    assert reply.status_code == status
    if status != 200:
        assert COMMITTED not in reply.headers and "etag" not in reply.headers and "Intro" not in reply.text
    return reply


def proven(s, base, edit, saved, latest):
    before = s.path.read_bytes()
    reply = recover(s, base, edit)
    assert reply.headers[COMMITTED] == saved.headers["etag"]
    assert reply.headers[BASE] == base
    assert reply.headers["X-Story-Edit-Revision"] == saved.headers["X-Story-Edit-Revision"]
    assert reply.headers["X-Story-Edit-Id"] == edit["editId"]
    assert reply.headers["X-Story-Role"] == "editor"
    assert reply.headers["etag"] == latest.headers["etag"] and reply.content == latest.content
    assert before == s.path.read_bytes()
    return reply.headers[COMMITTED]


def test_reconnect_then_recover_a_queued_control_again(studio):
    s = studio
    base = s.create()["If-Match"]
    saved = recover(s, base, MOVE)
    assert COMMITTED not in saved.headers and COMMITTED not in recover(s, base, MOVE).headers
    b = send(s, saved.headers["etag"], gesture("move", 14, 18, baseRevision=2), "owner")
    c = send(s, b.headers["etag"], dict(EDIT, baseRevision=3), "owner")
    latest = send(s, c.headers["etag"], gesture("fadeIn", 1.5, 0.3, baseRevision=4), "owner")
    assert COMMITTED not in send(s, base, MOVE).headers
    ack = proven(s, base, MOVE, saved, latest)
    queued = gesture()
    sixth = recover(s, ack, queued)
    assert COMMITTED not in sixth.headers and sixth.headers["X-Story-Edit-Revision"] == "6"
    assert sixth.json()["project"]["clips"][0]["start"] == 18
    seventh = send(s, sixth.headers["etag"], gesture("gain", 0.4, 0.2, baseRevision=6), "owner")
    proven(s, ack, queued, sixth, seventh)
    proven(s, base, MOVE, saved, seventh)
    recover(s, base, dict(MOVE, after=20), 409)
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT count(*) FROM timeline_edits").fetchone()[0] == 6
        db.execute("DELETE FROM memberships WHERE role='editor'")
    recover(s, ack, queued, 403)


def test_recovery_after_a_merged_commit_and_later_reversal(studio):
    s = studio
    base = s.create()["If-Match"]
    send(s, base, EDIT, "owner")
    saved = send(s, base, MOVE)
    last = send(s, saved.headers["etag"], gesture("move", 14, 0.25, baseRevision=3), "owner")
    proven(s, base, MOVE, saved, last)


def test_recover_flag_requires_one_base_without_if_match(studio):
    s = studio
    tag = s.create()["If-Match"]
    before = s.path.read_bytes()
    headers = {**s.cookies["editor"], "Origin": ORIGIN, **SCOPED, "X-Story-Account": s.ids["editor"], RECOVER: "1"}
    with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
        for extra in ([(BASE, tag), (RECOVER, "1")], [(BASE, tag), (BASE, tag)], [("If-Match", tag)]):
            reply = client.post(URL+"/edits", headers=[*headers.items(), *extra], json=MOVE)
            assert reply.status_code == 412 and COMMITTED not in reply.headers
    for value in ("", "0", "true", "1, 1"):
        assert submit(s, {BASE: tag, RECOVER: value}, MOVE).status_code == 412
    assert submit(s, {RECOVER: "1"}, MOVE).status_code == 428
    assert s.path.read_bytes() == before


@pytest.mark.parametrize("damage", [
    "DELETE FROM timeline_edits WHERE revision=2",
    "DELETE FROM timeline_edits WHERE revision=4",
    "DELETE FROM version_audio WHERE revision=3",
    "UPDATE story_versions SET body=x'00' WHERE revision=2",
    "UPDATE story_versions SET body=x'00' WHERE revision=3",
    "UPDATE timeline_edits SET parent_etag='invalid' WHERE revision=4",
    "UPDATE timeline_edits SET intent=x'00' WHERE revision=2",
    "UPDATE timeline_edits SET edit_id='other' WHERE revision=4",
    "UPDATE timeline_edits SET revision=5 WHERE revision=4",
])
def test_recovery_rejects_unverified_prefix_commit_or_suffix(studio, damage):
    s = studio
    tag = s.create()["If-Match"]
    send(s, tag, EDIT, "owner")
    saved = send(s, tag, MOVE)
    last = send(s, saved.headers["etag"], gesture(baseRevision=3), "owner")
    with catalog.connect(s.path) as db:
        db.execute(damage)
    before = s.path.read_bytes()
    recover(s, tag, MOVE, 412)
    assert send(s, tag, MOVE).content == last.content
    assert s.path.read_bytes() == before


def test_parent_predating_the_replayed_base_is_also_proven(studio):
    s = studio
    tag = s.create()["If-Match"]
    a = send(s, tag, EDIT, "owner")
    saved = send(s, a.headers["etag"], dict(MOVE, baseRevision=2))
    last = send(s, tag, gesture(), "owner")
    proven(s, a.headers["etag"], dict(MOVE, baseRevision=2), saved, last)
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM timeline_edits WHERE revision=2")
    recover(s, a.headers["etag"], dict(MOVE, baseRevision=2), 412)


def test_valid_older_digest_cannot_hide_a_same_field_conflict(studio):
    s = studio
    tag = s.create()["If-Match"]
    saved = send(s, tag, MOVE)
    b = send(s, saved.headers["etag"], gesture("move", 14, 0.25, baseRevision=2), "owner")
    c = send(s, b.headers["etag"], gesture("move", 0.25, 17, baseRevision=3), "owner")
    proven(s, tag, MOVE, saved, c)
    with catalog.connect(s.path) as db:
        fields = json.loads(db.execute("SELECT intent FROM timeline_edits WHERE revision=4").fetchone()[0])
        fields["baseRevision"] = 1
        db.execute("UPDATE timeline_edits SET intent=?, parent_etag=? WHERE revision=4", (
            json.dumps(fields, sort_keys=True, separators=(",", ":")).encode(), tag,
        ))
    recover(s, tag, MOVE, 412)


def crossed_queue(s):
    # A second device has its own session but the same account. Its edits
    # are absent from the original tab's queue, even after a merged reply.
    tag = s.create()["If-Match"]
    with catalog.connect(s.path) as db:
        db.execute("UPDATE sessions SET account_id=? WHERE account_id=?", (s.ids["editor"], s.ids["other"]))
    s.ids["other"] = s.ids["editor"]
    first = send(s, tag, MOVE)
    a = send(s, first.headers["etag"], dict(EDIT, baseRevision=2), "other")
    b = send(s, a.headers["etag"], gesture("trimEnd", 0.625, 0.875, baseRevision=3), "other")
    last = send(s, b.headers["etag"], gesture(baseRevision=4), "other")
    original = proven(s, tag, MOVE, first, last)
    fade = send(s, original, gesture("fadeIn", 1.5, 0.5))
    assert fade.headers["X-Story-Edit-Revision"] == "6"
    return tag, first, fade.headers["etag"]


def test_own_merged_receipt_does_not_acknowledge_skipped_same_login_edits(studio):
    s = studio
    tag, first, sixth = crossed_queue(s)
    trim = gesture("trimEnd", 0.875, 0.5)

    def compare(parent):
        before = s.path.read_bytes()
        reply = submit(s, {BASE: parent, RECOVER: "1"}, trim)
        assert reply.status_code == 412 and reply.headers.get("X-Story-Conflict") == "timing-return"
        assert reply.headers[BASE] == parent and COMMITTED not in reply.headers
        assert "X-Story-Edit-Revision" not in reply.headers and s.path.read_bytes() == before

    compare(sixth)

    # The original tab can still depend on its own move and its own fade.
    follow = gesture("move", 14, 18)
    seventh = send(s, sixth, follow)
    eighth = send(s, seventh.headers["etag"], gesture("fadeIn", 0.5, 0.2))
    compare(eighth.headers["etag"])
    proven(s, sixth, follow, seventh, eighth)
    proven(s, tag, MOVE, first, eighth)


def test_recovery_rejects_an_older_receipt_that_crossed_its_own_device_gap(studio):
    s = studio
    tag, first, sixth = crossed_queue(s)
    fresh = gesture("trimEnd", 0.875, 0.5, baseRevision=6)
    seventh = send(s, sixth, fresh)
    eighth = send(s, seventh.headers["etag"], gesture("fadeOut", 0.1, 0.3, baseRevision=7))
    proven(s, tag, MOVE, first, eighth)
    # Reproduce the receipt a server would leave if it treated the same
    # login's crossed edits as acknowledged before the queued trim.
    old = dict(fresh, baseRevision=1)
    with catalog.connect(s.path) as db:
        db.execute("UPDATE timeline_edits SET intent=? WHERE revision=7",
                   (json.dumps(old, sort_keys=True, separators=(",", ":")).encode(),))
    recover(s, tag, MOVE, 412)
    recover(s, sixth, old, 412)
