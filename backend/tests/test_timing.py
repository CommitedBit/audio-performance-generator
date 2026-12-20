"""Disputed gestures show a verified snapshot. A timing choice is one conditional change."""
from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor

import pytest
from test_edit_merge import MOVE, gesture, send
from test_move_conflict import conflict, ordinary
from test_story_documents import EDIT
from test_story_documents import studio as studio

from app import catalog, timeline_edits

LEFT = gesture("trimStart", 0.125, 0.25)
BEFORE = {"start": 0.25, "offset": 0.125, "duration": 0.875}
AFTER = {"start": 0.375, "offset": 0.25, "duration": 0.5}


def timing(before=BEFORE, after=AFTER, revision=1):
    return gesture("timing", before, after, baseRevision=revision)


@pytest.mark.parametrize("left,right,kind", [
    (MOVE, LEFT, "timing"), (LEFT, MOVE, "timing"),
    (LEFT, gesture("trimStart", 0.125, 0.5), "timing"),
    (EDIT, gesture("trimEnd", 0.875, 0.5), "timing"),
    (LEFT, EDIT, "edges"), (EDIT, LEFT, "edges"),
    (gesture("trimStart", 0.125, 0.75), gesture("trimEnd", 0.875, 0.25), "edges"),
    (gesture("trimEnd", 0.875, 0.25), gesture("trimStart", 0.125, 0.75), "edges"),
])
def test_two_verified_cuts_need_a_current_decision(studio, left, right, kind):
    s = studio
    tag = s.create()["If-Match"]
    first = send(s, tag, left, "owner")
    choice = conflict(s, tag, right, kind=kind)
    assert choice.content == first.content
    ordinary(s, tag, right, header="If-Match")
    ordinary(s, tag, dict(right, before=0.2))


@pytest.mark.parametrize("control", [gesture(), gesture("fadeIn", 1.5, 0.3), gesture("fadeOut", 0.1, 0.2)])
@pytest.mark.parametrize("first", [True, False])
def test_controls_can_cross_a_left_trim(studio, control, first):
    s = studio
    tag = s.create()["If-Match"]
    a, b = (control, LEFT) if first else (LEFT, control)
    send(s, tag, a, "owner")
    combined = send(s, tag, b)
    clip = combined.json()["project"]["clips"][0]
    assert (clip["offset"], clip["start"], clip["duration"]) == (0.25, 0.375, 0.75)
    assert clip[control["kind"]] == control["after"]
    conflict(s, tag, EDIT, kind="edges")


def test_multiple_cuts_are_not_an_isolated_opposite_edge(studio):
    s = studio
    tag = s.create()["If-Match"]
    right = send(s, tag, EDIT, "owner")
    send(s, right.headers["etag"], gesture("trimEnd", 0.625, 0.5, baseRevision=2), "owner")
    conflict(s, tag, LEFT, kind="timing")


def test_atomic_choice_preserves_other_fields_retries_and_history(studio):
    s = studio
    tag = s.create()["If-Match"]
    send(s, tag, LEFT, "owner")
    current = conflict(s, tag, EDIT, kind="edges")
    base = current.headers["etag"]
    before = dict(AFTER, duration=0.75)
    edit = timing(before, AFTER, 2)
    with ThreadPoolExecutor(max_workers=4) as pool:
        replies = list(pool.map(lambda _: send(s, base, edit), range(4)))
    assert {r.headers["X-Story-Edit-Revision"] for r in replies} == {"3"}
    assert len({r.content for r in replies}) == 1
    assert replies[0].json()["project"]["clips"][0] == {**s.doc["project"]["clips"][0], **AFTER}
    conflict(s, base, gesture("move", 0.375, 3, baseRevision=2), "owner", kind="timing")
    latest = send(s, tag, gesture(), "owner")
    replay = send(s, base, edit)
    assert replay.content == latest.content and replay.headers["X-Story-Edit-Revision"] == "3"
    send(s, base, dict(edit, after=dict(AFTER, start=1)), status=409)
    with catalog.connect(s.path) as db:
        receipt = db.execute("SELECT * FROM timeline_edits WHERE revision=3").fetchone()
        assert json.loads(receipt["intent"]) == edit and receipt["parent_etag"] == base
        assert db.execute("SELECT COUNT(*) FROM story_versions").fetchone()[0] == 3
        db.execute("UPDATE memberships SET role='viewer' WHERE role='editor'")
    ordinary(s, base, edit, status=403)


def test_timing_requires_exact_origin_and_rechecks_current_placement(studio):
    s = studio
    tag = s.create()["If-Match"]
    edit = timing()
    ordinary(s, tag, edit, header="If-Match")
    for field in BEFORE:
        ordinary(s, tag, timing({**BEFORE, field: 0.5}))
    latest = send(s, tag, gesture(), "owner")
    ordinary(s, tag, timing(before=dict(BEFORE, start=4)))
    ordinary(s, latest.headers["etag"], edit)
    send(s, tag, LEFT, "owner")
    conflict(s, tag, edit, kind="timing")


def test_reject_invalid_timing_and_private_fields(studio):
    s = studio
    tag = s.create()["If-Match"]
    for bad in (0, None, {}, {"start": 1}, dict(AFTER, draft="hidden"), dict(AFTER, duration=True),
                dict(AFTER, start="2"), dict(AFTER, offset=-1), dict(AFTER, duration=0),
                dict(AFTER, duration=0.099), dict(AFTER, duration=0.751), BEFORE):
        ordinary(s, tag, timing(after=bad), status=400)
    good = send(s, tag, timing(after=dict(AFTER, duration=0.1)))
    assert good.json()["project"]["clips"][0]["duration"] == 0.1


def test_timing_receipt_requires_one_exact_origin(studio):
    s = studio
    tag = s.create()["If-Match"]
    newer = send(s, tag, MOVE, "owner")
    send(s, newer.headers["etag"], timing(before=dict(BEFORE, start=14), revision=2))
    with catalog.connect(s.path) as db:
        db.execute("UPDATE timeline_edits SET parent_etag=? WHERE revision=3", (tag,))
        edit = json.loads(db.execute("SELECT intent FROM timeline_edits WHERE revision=3").fetchone()[0])
        edit["baseRevision"] = 1
        db.execute("UPDATE timeline_edits SET intent=? WHERE revision=3",
                   (json.dumps(edit, sort_keys=True, separators=(",", ":")).encode(),))
    ordinary(s, newer.headers["etag"], gesture(baseRevision=2))


def test_timing_wire_rejects_disguised_noop_or_invalid_values():
    values = dict(BEFORE, start=2**53)
    for raw in (timing(values, dict(values, start=2**53+1)), timing(after=dict(AFTER, start=float("inf"))),
                timing(before=dict(BEFORE, duration=-1)), timing(before=dict(BEFORE, gain=0.5))):
        with pytest.raises(ValueError):
            timeline_edits.decode(json.dumps(raw).encode(), EDIT["projectId"])


def test_stale_comparison_cannot_offer_an_invalid_local_cut(studio):
    s = studio
    tag = s.create()["If-Match"]
    send(s, tag, LEFT, "owner")
    ordinary(s, tag, timing(after=dict(AFTER, duration=0.8)))
    ordinary(s, tag, timing(after=dict(AFTER, duration=0.01)))
    ordinary(s, tag, timing(after=dict(AFTER, offset=1)))


def test_short_clip_minimum_and_rounding_match_handle_limits(studio):
    s = studio
    s.doc["project"]["clips"][0]["duration"] = 0.05
    before = dict(BEFORE, duration=0.05)
    tag = s.create()["If-Match"]
    ordinary(s, tag, timing(before, dict(AFTER, duration=0.04)), status=400)
    short = send(s, tag, timing(before, dict(AFTER, duration=0.05)))
    chosen = dict(AFTER, offset=0.9, duration=0.1)
    reply = send(s, short.headers["etag"], timing(dict(AFTER, duration=0.05), chosen, 2))
    assert reply.json()["project"]["clips"][0] == {**s.doc["project"]["clips"][0], **chosen}


@pytest.mark.parametrize("damage", ["none", "missing", "wrong-body"])
def test_timing_can_cross_only_proven_independent_changes(studio, damage):
    s = studio
    tag = s.create()["If-Match"]
    control = send(s, tag, gesture(), "owner")
    other = send(s, tag, gesture("move", 3, 7, clipId="clip-2"), "owner")
    choice = timing()
    result = send(s, tag, choice)
    line, second = result.json()["project"]["clips"]
    assert line == {**s.doc["project"]["clips"][0], **AFTER, "gain": 0.4}
    assert second["start"] == 7
    assert send(s, tag, choice).headers["X-Story-Edit-Revision"] == "4"
    later = gesture("fadeIn", 1.5, 0.2, baseRevision=3)
    if damage == "none":
        assert send(s, other.headers["etag"], later, "owner").headers["X-Story-Edit-Revision"] == "5"
    else:
        # The new request began at revision 3, but the earlier timing
        # receipt depends on the independent interval back to revision 1.
        with catalog.connect(s.path) as db:
            if damage == "missing":
                db.execute("DELETE FROM timeline_edits WHERE revision=2")
            else:
                db.execute("UPDATE story_versions SET body=? WHERE revision=1", (control.content,))
        ordinary(s, other.headers["etag"], later)
