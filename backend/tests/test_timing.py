"""Disputed gestures show a verified snapshot. A timing choice is one conditional change."""
from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor

import pytest
from test_edit_merge import BASE, MOVE, gesture, send
from test_edit_recovery import COMMITTED, RECOVER, proven
from test_move_conflict import conflict, ordinary
from test_story_documents import EDIT, submit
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


@pytest.mark.parametrize("peer", ["owner", "editor"])
@pytest.mark.parametrize("remote,local,first_kind,reset_kind", [
    (MOVE, gesture("move", 0.25, 18), "move", "move-return"),
    (LEFT, gesture("trimStart", 0.125, 0.5), "timing", "timing-return"),
    (EDIT, gesture("trimEnd", 0.875, 0.5), "timing", "timing-return"),
    (LEFT, MOVE, "timing", "timing-return"),
    (EDIT, LEFT, "edges", "timing-return"),
    (MOVE, timing(), "timing", "timing-return"),
    (timing(), LEFT, "timing", "timing-return"),
])
def test_returned_placement_requires_fresh_choice(studio, peer, remote, local, first_kind, reset_kind):
    s = studio
    base = s.create()["If-Match"]
    first = send(s, base, remote, peer)
    assert conflict(s, base, local, kind=first_kind).content == first.content
    undo = gesture(remote["kind"], remote["after"], remote["before"], baseRevision=2)
    reverted = send(s, first.headers["etag"], undo, peer)
    assert reverted.json() == s.doc
    latest = conflict(s, base, local, kind=reset_kind)
    assert latest.content == reverted.content
    retry = submit(s, {BASE: base, RECOVER: "1"}, local)
    assert retry.status_code == 412 and retry.headers["X-Story-Conflict"] == reset_kind
    assert retry.headers["etag"] == latest.headers["etag"] and COMMITTED not in retry.headers
    ordinary(s, base, local, header="If-Match")
    ordinary(s, base, local, actor="viewer", status=403)
    if local["kind"] != "timing":
        ordinary(s, base, dict(local, before=0.2))
    choice = gesture(local["kind"], local["before"], local["after"], baseRevision=3)
    saved = send(s, latest.headers["etag"], choice)
    after = send(s, base, gesture("move", 3, 5, clipId="clip-2"))
    assert after.headers["X-Story-Edit-Revision"] == "5"
    proven(s, latest.headers["etag"], choice, saved, after)


@pytest.mark.parametrize("damage", ["missing", "link", "intent", "parent", "body"])
@pytest.mark.parametrize("remote,local", [(MOVE, gesture("move", 0.25, 18)), (LEFT, EDIT)])
def test_returned_placement_requires_two_proved_legs(studio, remote, local, damage):
    s = studio
    base = s.create()["If-Match"]
    first = send(s, base, remote, "owner")
    undo = gesture(remote["kind"], remote["after"], remote["before"], baseRevision=2)
    send(s, first.headers["etag"], undo, "owner")
    with catalog.connect(s.path) as db:
        if damage == "missing":
            db.execute("DELETE FROM timeline_edits WHERE revision=2")
        elif damage == "link":
            db.execute("DELETE FROM version_audio WHERE revision=1")
        elif damage == "intent":
            db.execute("UPDATE timeline_edits SET edit_id='missing' WHERE revision=3")
        elif damage == "parent":
            db.execute("UPDATE timeline_edits SET parent_etag=? WHERE revision=3", (base,))
        elif damage == "body":
            db.execute("UPDATE story_versions SET body=x'00' WHERE revision=2")
    ordinary(s, base, local, **{RECOVER: "1"})


def test_returned_placement_after_an_independent_right_trim(studio):
    s = studio
    base = s.create()["If-Match"]
    first = send(s, base, MOVE, "owner")
    second = send(s, first.headers["etag"], dict(EDIT, baseRevision=2), "owner")
    latest = send(s, second.headers["etag"], gesture("move", 14, 0.25, baseRevision=3), "owner")
    assert conflict(s, base, gesture("move", 0.25, 18), kind="move-return").content == latest.content
    # A mixed timing decision would replace both changes, so needs exact placement.
    assert conflict(s, base, timing(), kind="timing").content == latest.content


def test_returned_placement_is_relative_to_replacement(studio):
    s = studio
    base = s.create()["If-Match"]
    first = send(s, base, MOVE, "owner")
    parent = first.headers["etag"]
    replacement = gesture("move", 14, 18, baseRevision=2)
    cut = timing(dict(BEFORE, start=14), AFTER, 2)
    second = send(s, parent, gesture("move", 14, 0.25, baseRevision=2), "owner")
    conflict(s, parent, replacement)
    conflict(s, parent, cut, kind="timing")
    send(s, second.headers["etag"], gesture("move", 0.25, 14, baseRevision=3), "owner")
    conflict(s, parent, replacement, kind="move-return")
    conflict(s, parent, cut, kind="timing-return")
    conflict(s, base, gesture("move", 0.25, 18))


@pytest.mark.parametrize("sequence", ["between", "after", "atomic"])
def test_move_compares_only_position_when_cut_returns_to_original_bounds(studio, sequence):
    s = studio
    base = s.create()["If-Match"]
    if sequence == "atomic":
        saved = send(s, base, timing(after=dict(BEFORE, start=0.5)), "owner")
    else:
        left = send(s, base, LEFT, "owner")
        if sequence == "between":
            moved = send(s, left.headers["etag"], gesture("move", 0.375, 0.625, baseRevision=2), "owner")
            saved = send(s, moved.headers["etag"], gesture("trimStart", 0.25, 0.125, baseRevision=3), "owner")
        else:
            restored = send(s, left.headers["etag"], gesture("trimStart", 0.25, 0.125, baseRevision=2), "owner")
            saved = send(s, restored.headers["etag"], gesture("move", 0.25, 0.5, baseRevision=3), "owner")
    assert timeline_edits.placement(saved.json()["project"]["clips"][0]) == dict(BEFORE, start=0.5)
    assert conflict(s, base, MOVE).content == saved.content
    assert conflict(s, base, LEFT, kind="timing").content == saved.content
