"""A 412 can describe a move choice only after complete, authorized history verification."""
from __future__ import annotations

import json

import pytest
from test_edit_merge import BASE, MOVE, gesture, send
from test_story_documents import EDIT, URL, submit
from test_story_documents import studio as studio

from app import catalog

CHOICE = "X-Story-Conflict"


def conflict(s, tag, edit, actor="editor", *, kind="move"):
    before = s.path.read_bytes()
    response = submit(s, {BASE: tag}, edit, actor)
    assert response.status_code == 412 and response.headers.get(CHOICE) == kind
    assert response.headers["X-Story-Edit-Id"] == edit["editId"]
    assert response.headers[BASE] == tag
    assert "X-Story-Edit-Revision" not in response.headers
    assert response.headers["X-Story-Role"] == actor
    opened = s.send(actor)
    assert response.content == opened.content and response.headers["etag"] == opened.headers["etag"]
    assert s.path.read_bytes() == before
    return response


def ordinary(s, tag, edit, *, header=BASE, status=412, **extra):
    before = s.path.read_bytes()
    result = submit(s, {header: tag}, edit, **extra)
    assert result.status_code == status
    assert set(result.json()) == {"detail"}
    for name in (CHOICE, BASE, "X-Story-Edit-Id", "X-Story-Edit-Revision", "ETag", "X-Story-Role"):
        assert name not in result.headers
    assert before == s.path.read_bytes()


@pytest.mark.parametrize("saved,wanted,actor", [(14, 18, "editor"), (18, 14, "owner"), (14, 14, "editor")])
def test_verified_move_choice_or_already_saved_never_writes(studio, saved, wanted, actor):
    s = studio
    tag = s.create()["If-Match"]
    first = send(s, tag, dict(MOVE, after=saved), "owner")
    edit = gesture("move", 0.25, wanted)
    for _ in range(2):
        choice = conflict(s, tag, edit, actor)
        assert choice.content == first.content
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT COUNT(*) FROM story_versions").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM timeline_edits").fetchone()[0] == 1
    # Keeping the saved position, or finding it already matches, needs only a read.
    assert s.send(actor).content == first.content


def test_fresh_decision_preserves_other_edits_and_replays_once(studio):
    s = studio
    tag = s.create()["If-Match"]
    send(s, tag, MOVE, "owner")
    proposed = gesture("move", 0.25, 18)
    first = conflict(s, tag, proposed)
    send(s, tag, EDIT, "owner")
    send(s, tag, gesture("move", 3, 9, clipId="clip-2"), "owner")
    current = conflict(s, tag, proposed)
    assert current.headers["etag"] != first.headers["etag"]
    decision = gesture("move", 14, 18, baseRevision=2)
    saved = send(s, first.headers["etag"], decision)
    assert saved.headers["X-Story-Edit-Revision"] == "5"
    assert CHOICE not in saved.headers
    line, other = saved.json()["project"]["clips"]
    assert line == dict(s.doc["project"]["clips"][0], start=18, duration=0.625)
    assert other == dict(s.doc["project"]["clips"][1], start=9)
    repeat = send(s, first.headers["etag"], decision)
    assert repeat.content == saved.content == s.send("owner").content
    assert repeat.headers["X-Story-Edit-Revision"] == "5"


def test_later_competing_position_and_verified_queue_prefix(studio):
    s = studio
    tag = s.create()["If-Match"]
    own = send(s, tag, MOVE)
    submitted = own.headers["etag"]
    next_move = send(s, submitted, gesture("move", 14, 16, baseRevision=2), "owner")
    last = send(s, next_move.headers["etag"], gesture("move", 16, 15, baseRevision=3), "owner")
    assert conflict(s, tag, gesture("move", 0.25, 18)).content == last.content
    assert conflict(s, submitted, gesture("move", 14, 18)).content == last.content
    ordinary(s, submitted, gesture("move", 0.25, 18))
    ordinary(s, next_move.headers["etag"], gesture("move", 16, 18))


def test_only_valid_opted_in_competitors_can_receive_the_timeline(studio):
    s = studio
    tag = s.create()["If-Match"]
    first = send(s, tag, MOVE, "owner")
    proposed = gesture("move", 0.25, 18)
    ordinary(s, tag, proposed, header="If-Match")
    ordinary(s, tag, proposed, **{"If-Match": tag})
    ordinary(s, tag, proposed, **{"X-Story-Account": s.ids["other"]}, status=401)
    ordinary(s, tag, proposed, **{"X-Story-Project": "other"}, status=403)
    ordinary(s, '"1-' + "0"*64 + '"', proposed)
    for changed in ({"before": 14}, {"before": 13}, {"baseRevision": 2}, {"clipId": "missing"}):
        ordinary(s, tag, dict(proposed, **changed))
    conflict(s, tag, gesture("trimStart", 0.125, 0.25), kind="timing")
    ordinary(s, first.headers["etag"], proposed)
    with catalog.connect(s.path) as db:
        db.execute("UPDATE memberships SET role='viewer' WHERE account_id=?", (s.ids["editor"],))
    ordinary(s, tag, proposed, status=403)


@pytest.mark.parametrize("later", ["left", "back", "overwrite", "missing", "parent", "intent", "history"])
def test_a_move_alone_is_insufficient_for_a_decision(studio, later):
    s = studio
    tag = s.create()["If-Match"]
    first = send(s, tag, MOVE, "owner")
    latest = first.headers["etag"]
    if later == "left":
        send(s, latest, gesture("trimStart", 0.125, 0.375, baseRevision=2), "owner")
        conflict(s, tag, gesture("move", 0.25, 18), kind="timing")
        return
    elif later == "back":
        send(s, latest, gesture("move", 14, 0.25, baseRevision=2), "owner")
        conflict(s, tag, gesture("move", 0.25, 18), kind="move-return")
        return
    elif later == "overwrite":
        assert s.send("owner", "PUT", URL, first.json(), {"If-Match": latest}).status_code == 200
    else:
        gain = gesture(baseRevision=2)
        send(s, latest, gain, "owner")
        with catalog.connect(s.path) as db:
            if later == "missing":
                db.execute("DELETE FROM timeline_edits WHERE revision=3")
            if later == "parent":
                db.execute("UPDATE timeline_edits SET parent_etag='broken' WHERE revision=3")
            if later == "intent":
                false = json.dumps(dict(gain, after=0.9), sort_keys=True, separators=(",", ":")).encode()
                db.execute("UPDATE timeline_edits SET intent=? WHERE revision=3", (false,))
            if later == "history":
                db.execute("UPDATE story_versions SET body=? WHERE revision=2", (b"{}",))
    ordinary(s, tag, gesture("move", 0.25, 18))


@pytest.mark.parametrize("studio", [{"target": 16}, {}], indirect=True, ids=["catalog16", "current"])
@pytest.mark.parametrize("damage", ["missing", "wrong"])
@pytest.mark.parametrize("pending,marker", [
    (gesture("move", 0.25, 18), "move"),
    (gesture("trimStart", 0.125, 0.25), "timing"),
    (EDIT, None),
])
def test_scalar_comparison_checks_every_recording_link(studio, damage, pending, marker):
    s = studio
    base = s.create()["If-Match"]
    first = send(s, base, gesture(), "owner")
    latest = send(s, first.headers["etag"], dict(MOVE, baseRevision=2), "owner")
    if marker:
        assert conflict(s, base, pending, kind=marker).content == latest.content
    with catalog.connect(s.path) as db:
        if damage == "missing":
            db.execute("DELETE FROM version_audio WHERE revision=1")
        else:
            db.execute("UPDATE version_audio SET media_id=(SELECT id FROM media WHERE source_id=?) "
                       "WHERE revision=2", (s.sources["editor"],))
    ordinary(s, base, pending)
    ordinary(s, base, pending, **{"X-Story-Recover": "1", "X-Story-Title-Merge": "1"})
    # Fresh writes need no historical proof.
    saved = send(s, latest.headers["etag"], dict(EDIT, baseRevision=3))
    assert saved.headers["X-Story-Edit-Revision"] == "4"
