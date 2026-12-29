"""An isolated opposite trim crossed by this device's acknowledged offline queue."""
from __future__ import annotations

import pytest
from test_edit_merge import BASE, gesture, send
from test_edit_recovery import RECOVER, proven
from test_move_conflict import conflict, ordinary
from test_story_documents import EDIT, submit
from test_story_documents import studio as studio
from test_timing import AFTER, LEFT

from app import catalog, timeline_edits


def unrelated():
    return gesture("gain", 0, 0.2, clipId="clip-2")


@pytest.mark.parametrize("peer,queued", [(LEFT, EDIT), (EDIT, LEFT)])
@pytest.mark.parametrize("actor", ["owner", "editor"])
def test_queued_opposite_edges_after_merged_gain(studio, peer, queued, actor):
    s = studio
    base = s.create()["If-Match"]
    send(s, base, peer, actor)
    gain = unrelated()
    ack = send(s, base, gain)
    parent = ack.headers["etag"]
    before = s.path.read_bytes()
    for _ in range(2):
        assert send(s, base, gain).headers["etag"] == parent
        reply = submit(s, {BASE: parent, RECOVER: "1"}, queued)
        assert reply.status_code == 412
        assert reply.headers.get("X-Story-Conflict") == "edges"
        assert reply.headers["X-Story-Edit-Id"] == queued["editId"]
        assert reply.headers["X-Story-Edits"] == "1" and reply.headers["X-Story-Role"] == "editor"
        assert reply.headers["etag"] == reply.headers[BASE] == parent
        assert "X-Story-Edit-Revision" not in reply.headers
        assert reply.content == ack.content and s.path.read_bytes() == before

    clip = reply.json()["project"]["clips"][0]
    combined = dict(queued, kind="timing", before=timeline_edits.placement(clip), after=AFTER, baseRevision=3)
    saved = send(s, parent, combined)
    latest = send(s, parent, gesture())
    assert latest.headers["X-Story-Edit-Revision"] == "5"
    a, b = latest.json()["project"]["clips"]
    assert a == {**s.doc["project"]["clips"][0], **AFTER, "gain": 0.4}
    assert b["gain"] == 0.2
    proven(s, parent, combined, saved, latest)
    proven(s, base, gain, ack, latest)


@pytest.mark.parametrize("fault", ["foreign", "mixed", "receipt", "links", "before", "aba", "stale-tag", "revoked"])
def test_queued_comparison_requires_proven_history(studio, fault):
    s = studio
    base = s.create()["If-Match"]
    first = send(s, base, EDIT, "owner")
    if fault == "aba":
        send(s, first.headers["etag"], gesture("trimEnd", 0.625, 0.875, baseRevision=2), "owner")
    origin = first.headers["etag"] if fault == "mixed" else base
    # The mixed parent chain ends in a foreign receipt even though the last gain is ours.
    gain = dict(unrelated(), baseRevision=2) if fault == "mixed" else unrelated()
    tag = send(s, origin, gain, "owner" if fault == "foreign" else "editor").headers["etag"]
    queued = LEFT
    if fault == "receipt":
        with catalog.connect(s.path) as db:
            db.execute("UPDATE timeline_edits SET edit_id='bad' WHERE revision=3")
    elif fault == "links":
        with catalog.connect(s.path) as db:
            db.execute("DELETE FROM version_audio WHERE revision=2")
    elif fault == "before":
        queued = dict(LEFT, before=0.15)
    elif fault == "stale-tag":
        tag = '"3-' + 'a'*64 + '"'
    elif fault == "revoked":
        with catalog.connect(s.path) as db:
            db.execute("DELETE FROM memberships WHERE role='editor'")
    if fault == "aba":
        conflict(s, tag, queued, kind="timing-return")
        return
    ordinary(s, tag, queued, status=403 if fault == "revoked" else 412, **{RECOVER: "1"})


def test_proves_multiple_own_receipts_and_includes_later_independent_changes(studio):
    s = studio
    base = s.create()["If-Match"]
    send(s, base, LEFT, "owner")
    ack = send(s, base, unrelated())
    second = send(s, ack.headers["etag"], gesture())
    parent = second.headers["etag"]
    latest = send(s, parent, gesture("fadeIn", 1.5, 1, baseRevision=4), "owner")
    reply = submit(s, {BASE: parent, RECOVER: "1"}, EDIT)
    assert reply.status_code == 412 and reply.headers["X-Story-Conflict"] == "edges"
    assert reply.headers[BASE] == parent and reply.headers["etag"] == latest.headers["etag"]
    assert reply.content == latest.content
    with catalog.connect(s.path) as db:
        db.execute("UPDATE timeline_edits SET actor_id=? WHERE revision=4", (s.ids["owner"],))
    ordinary(s, parent, EDIT, **{RECOVER: "1"})


@pytest.mark.parametrize("damage", [False, True])
def test_second_cut_before_combined_commit_rechecks_exact_comparison(studio, damage):
    s = studio
    tag = s.create()["If-Match"]
    saved = send(s, tag, EDIT, "owner")
    first = submit(s, {BASE: tag, RECOVER: "1"}, LEFT)
    assert first.status_code == 412 and first.headers["X-Story-Conflict"] == "edges"
    assert first.content == saved.content
    current = timeline_edits.placement(first.json()["project"]["clips"][0])
    combined = gesture("timing", current, AFTER, baseRevision=2)
    second = send(s, first.headers["etag"], gesture("trimEnd", 0.625, 0.5, baseRevision=2), "owner")

    if damage:
        with catalog.connect(s.path) as db:
            db.execute("DELETE FROM version_audio WHERE revision=2")
        ordinary(s, first.headers["etag"], combined, **{RECOVER: "1"})
        return
    before = s.path.read_bytes()
    for _ in range(2):
        reply = submit(s, {BASE: first.headers["etag"], RECOVER: "1"}, combined)
        assert reply.status_code == 412 and reply.headers["X-Story-Conflict"] == "timing"
        assert reply.content == second.content and reply.headers["etag"] == second.headers["etag"]
        assert "X-Story-Edit-Revision" not in reply.headers and s.path.read_bytes() == before
    # A new deliberate choice against the fresh snapshot can now commit.
    latest = timeline_edits.placement(reply.json()["project"]["clips"][0])
    choice = gesture("timing", latest, AFTER, baseRevision=3)
    applied = send(s, reply.headers["etag"], choice)
    moved = send(s, tag, gesture("move", 3, 5, clipId="clip-2"))
    assert moved.headers["X-Story-Edit-Revision"] == "5"
    assert moved.json()["project"]["clips"][1]["start"] == 5
    proven(s, reply.headers["etag"], choice, applied, moved)


@pytest.mark.parametrize("actor", ["owner", "editor"])
@pytest.mark.parametrize("moves", [1, 2])
def test_queued_left_after_merged_move_on_same_clip(studio, actor, moves):
    s = studio
    base = s.create()["If-Match"]
    send(s, base, EDIT, actor)
    move = gesture("move", 0.25, 14)
    first = moved = send(s, base, move)
    if moves == 2:
        moved = send(s, moved.headers["etag"], gesture("move", 14, 18))
    parent = moved.headers["etag"]
    before = s.path.read_bytes()
    comparison = submit(s, {BASE: parent, RECOVER: "1"}, LEFT)
    assert comparison.status_code == 412 and comparison.headers.get("X-Story-Conflict") == "edges"
    assert comparison.headers[BASE] == parent == comparison.headers["etag"]
    assert comparison.headers["X-Story-Edit-Id"] == LEFT["editId"]
    assert "X-Story-Edit-Revision" not in comparison.headers
    assert comparison.content == moved.content and s.path.read_bytes() == before

    old = timeline_edits.placement(comparison.json()["project"]["clips"][0])
    desired = dict(AFTER, start=(14 if moves == 1 else 18) + 0.125)
    combined = gesture("timing", old, desired, baseRevision=2 + moves)
    saved = send(s, parent, combined)
    assert timeline_edits.placement(saved.json()["project"]["clips"][0]) == desired
    follow = send(s, parent, gesture("move", 3, 5, clipId="clip-2"))
    proven(s, parent, combined, saved, follow)
    proven(s, base, move, first, follow)


@pytest.mark.parametrize("peer", ["owner", "editor"])
@pytest.mark.parametrize("another_move", [False, True])
def test_queued_trim_started_after_gain_acknowledgement_but_move_started_before(studio, peer, another_move):
    s = studio
    base = s.create()["If-Match"]
    gain = send(s, base, gesture()).headers["etag"]
    # The move started at revision 1 but was sent against the gain receipt
    # at 2. The left trim started at 2, before the move was acknowledged.
    send(s, gain, dict(EDIT, baseRevision=2), peer)
    move = gesture("move", 0.25, 14)
    first = moved = send(s, gain, move)
    if another_move:
        moved = send(s, moved.headers["etag"], gesture("move", 14, 18, baseRevision=2))
    parent = moved.headers["etag"]
    pending = dict(LEFT, baseRevision=2)
    assert conflict(s, parent, pending, kind="edges").content == moved.content
    before = s.path.read_bytes()
    retry = submit(s, {BASE: parent, RECOVER: "1"}, pending)
    assert retry.status_code == 412 and retry.headers.get("X-Story-Conflict") == "edges"
    assert retry.content == moved.content and s.path.read_bytes() == before

    old = timeline_edits.placement(moved.json()["project"]["clips"][0])
    desired = dict(AFTER, start=(18 if another_move else 14) + 0.125)
    combined = gesture("timing", old, desired, baseRevision=5 if another_move else 4)
    saved = send(s, parent, combined)
    assert saved.json()["project"]["clips"][0] == {**s.doc["project"]["clips"][0], **desired, "gain": 0.4}
    assert send(s, parent, combined).headers["etag"] == saved.headers["etag"]
    proven(s, gain, move, first, saved)


@pytest.mark.parametrize("fault", ["skipped", "newer", "foreign", "missing", "links", "second-cut"])
def test_mixed_gesture_bases_require_one_proven_chain_and_a_single_opposite_cut(studio, fault):
    s = studio
    base = s.create()["If-Match"]
    gain = send(s, base, gesture()).headers["etag"]
    cut = send(s, gain, dict(EDIT, baseRevision=2), "owner")
    if fault == "second-cut":
        send(s, cut.headers["etag"], gesture("trimEnd", 0.625, 0.5, baseRevision=3), "owner")
    # An otherwise valid receipt can skip the trim's base entirely or
    # lead back to it through another writer's unrelated receipt.
    origin = base if fault == "skipped" else gain
    if fault == "foreign":
        origin = send(s, gain, dict(unrelated(), baseRevision=2), "owner").headers["etag"]
    tag = send(s, origin, gesture("move", 0.25, 14)).headers["etag"]
    if fault == "newer":
        tag = send(s, tag, dict(unrelated(), baseRevision=4)).headers["etag"]
    elif fault == "missing":
        with catalog.connect(s.path) as db:
            db.execute("DELETE FROM timeline_edits WHERE revision=2")
    elif fault == "links":
        with catalog.connect(s.path) as db:
            db.execute("DELETE FROM version_audio WHERE revision=1")
    pending = dict(LEFT, baseRevision=2)
    if fault == "second-cut":
        conflict(s, tag, pending, kind="timing")
    else:
        ordinary(s, tag, pending, **{RECOVER: "1"})


def test_queued_comparison_validates_local_handle_after_move(studio):
    s = studio
    base = s.create()["If-Match"]
    send(s, base, EDIT, "owner")
    # The offset could previously move left, but a start of zero leaves
    # no space. Never offer this impossible cut as a comparison.
    moved = send(s, base, gesture("move", 0.25, 0))
    parent = moved.headers["etag"]
    ordinary(s, parent, gesture("trimStart", 0.125, 0))
    ordinary(s, parent, dict(LEFT, before=0.375))
    ordinary(s, parent, gesture("trimEnd", 0.75, 0.375))
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM version_audio WHERE revision=1")
    ordinary(s, parent, LEFT)


@pytest.mark.parametrize("sequence", ["same", "repeat", "newer"])
@pytest.mark.parametrize("prefix", [unrelated(), gesture("move", 0.25, 14)])
@pytest.mark.parametrize("actor", ["owner", "editor"])
def test_queued_timing_choice_preserves_prefix_and_exact_parent(studio, sequence, prefix, actor):
    s = studio
    base = s.create()["If-Match"]
    first = send(s, base, EDIT, actor)
    if sequence == "repeat":
        send(s, first.headers["etag"], gesture("trimEnd", 0.625, 0.5, baseRevision=2), actor)
    ack = latest = send(s, base, prefix)
    parent = ack.headers["etag"]
    if sequence == "newer":
        latest = send(s, parent, gesture("trimEnd", 0.625, 0.5, baseRevision=3), actor)
    queued = gesture("trimEnd", 0.875, 0.375) if sequence == "same" else LEFT
    before = s.path.read_bytes()
    for _ in range(2):
        reply = submit(s, {BASE: parent, RECOVER: "1"}, queued)
        assert reply.status_code == 412 and reply.headers.get("X-Story-Conflict") == "timing"
        assert reply.headers[BASE] == parent and reply.headers["etag"] == latest.headers["etag"]
        assert reply.headers["X-Story-Edit-Id"] == queued["editId"]
        assert "X-Story-Edit-Revision" not in reply.headers
        assert reply.content == latest.content and s.path.read_bytes() == before

    old = timeline_edits.placement(reply.json()["project"]["clips"][0])
    local = dict(s.doc["project"]["clips"][0])
    if prefix["kind"] == "move":
        assert timeline_edits.apply(local, prefix)
    assert timeline_edits.apply(local, queued)
    revision = int(latest.headers["X-Story-Edit-Revision"])
    decision = gesture("timing", old, timeline_edits.placement(local), baseRevision=revision)
    saved = send(s, reply.headers["etag"], decision)
    assert timeline_edits.placement(saved.json()["project"]["clips"][0]) == decision["after"]
    assert send(s, reply.headers["etag"], decision).content == saved.content
    proven(s, base, prefix, ack, saved)


@pytest.mark.parametrize("actor", ["owner", "editor"])
def test_queued_move_after_own_right_trim_detects_peer_round_trip(studio, actor):
    s = studio
    s.doc["project"]["clips"][0]["start"] = 10
    base = s.create()["If-Match"]
    away = send(s, base, gesture("move", 10, 18), actor)
    send(s, away.headers["etag"], gesture("move", 18, 10, baseRevision=2), actor)
    cut = send(s, base, EDIT)
    parent = cut.headers["etag"]
    queued = gesture("move", 10, 14)
    for _ in range(2):
        reply = conflict(s, parent, queued, kind="move-return")
        assert reply.content == cut.content and reply.json()["project"]["clips"][0]["duration"] == 0.625
    ordinary(s, parent, dict(queued, before=18))
    decision = send(s, parent, dict(queued, baseRevision=4))
    assert decision.json()["project"]["clips"][0] == dict(s.doc["project"]["clips"][0], start=14, duration=0.625)
    proven(s, base, EDIT, cut, decision)


@pytest.mark.parametrize("peer", ["owner", "editor"])
@pytest.mark.parametrize("kind,initial,first,away,wanted,marker", [
    ("trimEnd", 0.875, 0.625, 0.5, 0.375, "timing-return"),
    ("trimStart", 0.125, 0.25, 0.375, 0.5, "timing-return"),
    ("move", 0.25, 0.5, 0.625, 0.75, "move-return"),
])
def test_return_after_first_queued_gesture(studio, peer, kind, initial, first, away, wanted, marker):
    s = studio
    base = s.create()["If-Match"]
    prefix = gesture(kind, initial, first)
    pending = gesture(kind, first, wanted)
    saved = send(s, base, prefix)
    parent = saved.headers["etag"]
    changed = send(s, parent, gesture(kind, first, away, baseRevision=2), peer)
    restored = send(s, changed.headers["etag"], gesture(kind, away, first, baseRevision=3), peer)
    assert saved.json() == restored.json()
    headers = {RECOVER: "1", "X-Story-Title-Merge": "1"}
    before = s.path.read_bytes()
    for _ in range(2):
        reply = submit(s, {BASE: parent, **headers}, pending)
        assert reply.status_code == 412 and reply.headers.get("X-Story-Conflict") == marker
        assert reply.headers[BASE] == parent and reply.headers["etag"] == restored.headers["etag"]
        assert reply.headers["X-Story-Edit-Id"] == pending["editId"]
        assert "X-Story-Edit-Revision" not in reply.headers and "X-Story-Committed-ETag" not in reply.headers
        assert reply.content == restored.content and s.path.read_bytes() == before
    ordinary(s, parent, dict(pending, before=initial), **headers)
    ordinary(s, '"2-' + "0"*64 + '"', pending, **headers)
    ordinary(s, parent, pending, actor="owner", **headers)
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM version_audio WHERE revision=2")
    ordinary(s, parent, pending, **headers)


@pytest.mark.parametrize("prefix", [
    [EDIT, gesture("trimEnd", 0.625, 0.5)],
    [LEFT, gesture("trimEnd", 0.75, 0.5)],
])
def test_return_after_multiple_acknowledged_cuts(studio, prefix):
    s = studio
    tag = s.create()["If-Match"]
    for edit in prefix:
        tag = send(s, tag, edit).headers["etag"]
    away = send(s, tag, gesture("trimEnd", 0.5, 0.375, baseRevision=3), "owner")
    back = send(s, away.headers["etag"], gesture("trimEnd", 0.375, 0.5, baseRevision=4), "owner")
    pending = gesture("trimEnd", 0.5, 0.25)
    assert conflict(s, tag, pending, kind="timing-return").content == back.content
    ordinary(s, tag, dict(pending, before=0.625))
