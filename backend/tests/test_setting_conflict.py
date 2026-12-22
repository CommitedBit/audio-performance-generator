"""A same-setting comparison needs the original value and a complete, verified edit history."""
from __future__ import annotations

import json

import pytest
from test_edit_merge import BASE, MOVE, gesture, send
from test_edit_recovery import COMMITTED, RECOVER, proven
from test_move_conflict import CHOICE, conflict, ordinary
from test_story_documents import URL, submit
from test_story_documents import studio as studio

from app import catalog


@pytest.mark.parametrize("field,start", [("gain", 0.375), ("fadeIn", 1.5), ("fadeOut", 0.1)])
@pytest.mark.parametrize("wanted", [0.6, 0.5])
@pytest.mark.parametrize("writer", ["editor", "owner"])
def test_setting_comparison_is_read_only_even_when_values_agree(studio, field, start, wanted, writer):
    s = studio
    tag = s.create()["If-Match"]
    saved = send(s, tag, gesture(field, start, 0.6), "owner" if writer == "editor" else "editor")
    edit = gesture(field, start, wanted)
    choice = conflict(s, tag, edit, writer, kind="setting")
    assert choice.content == saved.content
    before = s.path.read_bytes()
    retry = submit(s, {BASE: tag, RECOVER: "1"}, edit, writer)
    assert retry.status_code == 412 and retry.headers[CHOICE] == "setting"
    assert retry.content == saved.content and retry.headers["etag"] == saved.headers["etag"]
    assert retry.headers[BASE] == tag and retry.headers["X-Story-Edit-Id"] == edit["editId"]
    assert COMMITTED not in retry.headers and "X-Story-Edit-Revision" not in retry.headers
    assert before == s.path.read_bytes()
    # Keeping the saved value can release a later move that began on the original revision.
    moved = send(s, tag, gesture("move", 3, 4, clipId="clip-2"), writer)
    assert moved.headers["X-Story-Edit-Revision"] == "3"
    assert moved.json()["project"]["clips"][0][field] == 0.6
    assert moved.json()["project"]["clips"][1]["start"] == 4


def test_new_setting_decision_rechecks_latest_and_keeps_receipts(studio):
    s = studio
    tag = s.create()["If-Match"]
    first = send(s, tag, gesture(), "owner")
    edit = gesture(after=0.8)
    old = conflict(s, tag, edit, kind="setting")
    decided = gesture("gain", 0.4, 0.8, baseRevision=2)
    later = send(s, first.headers["etag"], gesture("gain", 0.4, 0.5, baseRevision=2), "owner")
    changed = conflict(s, old.headers["etag"], decided, kind="setting")
    assert changed.content == later.content
    send(s, tag, gesture("fadeIn", 1.5, 0.2), "owner")
    fresh = gesture("gain", 0.5, 0.8, baseRevision=3)
    saved = send(s, changed.headers["etag"], fresh)
    assert saved.headers["X-Story-Edit-Revision"] == "5" and CHOICE not in saved.headers
    assert saved.json()["project"]["clips"][0] == dict(s.doc["project"]["clips"][0], gain=0.8, fadeIn=0.2)
    last = send(s, tag, MOVE, "owner")
    proven(s, changed.headers["etag"], fresh, saved, last)
    send(s, changed.headers["etag"], dict(fresh, after=0.9), status=409)


@pytest.mark.parametrize("actor", ["owner", "editor"])
def test_queued_control_uses_only_acknowledged_local_values(studio, actor):
    s = studio
    tag = s.create()["If-Match"]
    own = send(s, tag, gesture())
    send(s, own.headers["etag"], gesture("gain", 0.4, 0.7, baseRevision=2), actor)
    merged = send(s, own.headers["etag"], MOVE)
    parent = merged.headers["etag"]
    assert conflict(s, parent, gesture("gain", 0.4, 0.8), kind="setting").content == merged.content
    ordinary(s, parent, gesture(after=0.8))
    ordinary(s, parent, gesture("gain", 0.7, 0.8))


def test_only_valid_opted_in_setting_intent_can_receive_a_snapshot(studio):
    s = studio
    tag = s.create()["If-Match"]
    saved = send(s, tag, gesture(), "owner")
    edit = gesture(after=0.8)
    ordinary(s, tag, edit, header="If-Match")
    ordinary(s, tag, edit, **{"If-Match": tag})
    ordinary(s, tag, edit, status=403, actor="viewer")
    ordinary(s, tag, edit, status=401, **{"X-Story-Account": s.ids["other"]})
    ordinary(s, '"1-' + "0"*64 + '"', edit)
    for fields in ({"before": 0.4}, {"before": 0.1}, {"baseRevision": 2}, {"clipId": "unknown"}):
        ordinary(s, tag, dict(edit, **fields))
    ordinary(s, saved.headers["etag"], edit)
    for fields in ({"before": False}, {"after": -1}, {"after": edit["before"]}, {"kind": "unknown"}):
        ordinary(s, tag, dict(edit, **fields), status=400)


@pytest.mark.parametrize("damage", ["gap", "missing", "parent", "intent", "body", "audio", "crossed"])
def test_unproven_setting_changes_stay_closed(studio, damage):
    s = studio
    tag = s.create()["If-Match"]
    first = send(s, tag, gesture(), "owner")
    parent = first.headers["etag"]
    if damage == "gap":
        assert s.send("owner", "PUT", URL, first.json(), {"If-Match": parent}).status_code == 200
    else:
        later = gesture("gain", 0.4, 0.6, baseRevision=2)
        send(s, parent, later, "owner")
        with catalog.connect(s.path) as db:
            if damage == "missing":
                db.execute("DELETE FROM timeline_edits WHERE revision=3")
            if damage == "parent":
                db.execute("UPDATE timeline_edits SET parent_etag='bad' WHERE revision=3")
            if damage == "intent":
                db.execute("UPDATE timeline_edits SET intent=x'00' WHERE revision=3")
            if damage == "body":
                db.execute("UPDATE story_versions SET body=x'00' WHERE revision=2")
            if damage == "audio":
                db.execute("DELETE FROM version_audio WHERE revision=2")
            if damage == "crossed":
                # A valid older ETag cannot prove a gesture that silently crossed the first gain.
                raw = json.dumps(dict(later, baseRevision=1), sort_keys=True, separators=(",", ":")).encode()
                db.execute("UPDATE timeline_edits SET parent_etag=?, intent=? WHERE revision=3", (tag, raw))
    ordinary(s, tag, gesture(after=0.6))


def test_fade_comparison_requires_a_valid_proposed_pair(studio):
    s = studio
    s.doc["project"]["clips"][0]["fadeOut"] = 1e308
    tag = s.create()["If-Match"]
    send(s, tag, gesture("fadeIn", 1.5, 0.3), "owner")
    ordinary(s, tag, gesture("fadeIn", 1.5, 1e308))


@pytest.mark.parametrize("kind,initial", [("gain", 0.375), ("fadeIn", 1.5), ("fadeOut", 0.1)])
@pytest.mark.parametrize("desired", [0.5, 0.75])
def test_move_first_then_setting_can_be_compared_again(studio, kind, initial, desired):
    s = studio
    tag = s.create()["If-Match"]
    # The move commits across another device's change. Its reply cannot
    # retroactively make the pending control start from that other value.
    send(s, tag, gesture(kind, initial, 0.5), "owner")
    moved = send(s, tag, MOVE)
    parent = moved.headers["etag"]
    queued = gesture(kind, initial, desired)
    choice = conflict(s, parent, queued, kind="setting")
    assert choice.content == moved.content
    remote = send(s, parent, gesture(kind, 0.5, 0.25, baseRevision=3), "owner")
    assert conflict(s, parent, queued, kind="setting").content == remote.content

    fresh = gesture(kind, 0.25, desired, baseRevision=4)
    saved = send(s, remote.headers["etag"], fresh)
    later = send(s, parent, gesture("move", 3, 5, clipId="clip-2"))
    assert later.headers["X-Story-Edit-Revision"] == "6"
    line, bed = later.json()["project"]["clips"]
    assert (line[kind], line["start"], bed["start"]) == (desired, 14, 5)
    proven(s, remote.headers["etag"], fresh, saved, later)
    proven(s, tag, MOVE, moved, later)


@pytest.mark.parametrize("actor", ["owner", "editor"])
@pytest.mark.parametrize("first_move", [False, True])
def test_two_disputes_from_one_local_snapshot_preserve_remaining_move(studio, actor, first_move):
    s = studio
    base = s.create()["If-Match"]
    peer_gain = send(s, base, gesture(), actor)
    peer_fade = send(s, peer_gain.headers["etag"], gesture("fadeIn", 1.5, 0.2, baseRevision=2), actor)
    # A merged move's receipt skips both peer controls even on another
    # device of the same account. Without that proof, retain the old tag.
    snapshot = send(s, base, MOVE) if first_move else peer_fade
    parent = snapshot.headers["etag"] if first_move else base
    revision = 4 if first_move else 3
    first = conflict(s, parent, gesture(after=0.6), kind="setting")
    assert first.content == snapshot.content
    picked = gesture("gain", 0.4, 0.6, baseRevision=revision)
    gain = send(s, first.headers["etag"], picked)
    has_prefix = first_move or actor != "editor"
    parent = gain.headers["etag"] if has_prefix else base
    second = conflict(s, parent, gesture("fadeIn", 1.5, 0.3), kind="setting")
    assert second.content == gain.content
    other = gesture("fadeIn", 0.2, 0.3, baseRevision=revision + 1)
    fade = send(s, second.headers["etag"], other)
    after = gesture("move", 3, 5, clipId="clip-2")
    tag = fade.headers["etag"] if has_prefix else base
    moved = send(s, tag, after)
    line, bed = moved.json()["project"]["clips"]
    assert (line["gain"], line["fadeIn"], bed["start"]) == (0.6, 0.3, 5)
    assert moved.headers["X-Story-Edit-Revision"] == str(revision + 3)
    proven(s, first.headers["etag"], picked, gain, moved)
    proven(s, second.headers["etag"], other, fade, moved)
    assert send(s, tag, after).headers["etag"] == moved.headers["etag"]


def test_pending_move_after_mine_cannot_apply_peer_start(studio):
    s = studio
    base = s.create()["If-Match"]
    gain = send(s, base, gesture(), "owner")
    conflict(s, base, gesture(after=0.7), kind="setting")
    picked = send(s, gain.headers["etag"], gesture("gain", 0.4, 0.7, baseRevision=2))
    peer = send(s, picked.headers["etag"], gesture("move", 0.25, 16, baseRevision=3), "owner")
    comparison = conflict(s, picked.headers["etag"], MOVE)
    assert comparison.content == peer.content
    ordinary(s, picked.headers["etag"], gesture("move", 16, 12))


@pytest.mark.parametrize("field,start", [("gain", 0.4), ("fadeIn", 0), ("fadeOut", 0)])
@pytest.mark.parametrize("peer", ["owner", "editor"])
def test_returned_setting_requires_new_read_only_choice(studio, field, start, peer):
    s = studio
    s.doc["project"]["clips"][0][field] = start
    tag = s.create()["If-Match"]
    edit = gesture(field, start, 0.7)
    first = send(s, tag, gesture(field, start, 0.6), peer)
    choice = conflict(s, tag, edit, kind="setting")
    assert choice.content == first.content
    returned = send(s, first.headers["etag"], gesture(field, 0.6, start, baseRevision=2), peer)
    second = conflict(s, tag, edit, kind="setting-return")
    assert second.content == returned.content
    retry = submit(s, {BASE: tag, RECOVER: "1"}, edit)
    assert retry.status_code == 412 and retry.headers[CHOICE] == "setting-return"
    assert retry.headers["etag"] == second.headers["etag"] and COMMITTED not in retry.headers
    ordinary(s, tag, edit, header="If-Match")
    ordinary(s, tag, edit, actor="viewer", status=403)
    ordinary(s, tag, {**edit, "before": 0.6})
    fresh = gesture(field, start, 0.7, baseRevision=3)
    saved = send(s, second.headers["etag"], fresh)
    moved = send(s, tag, gesture("move", 3, 5, clipId="clip-2"))
    assert moved.headers["X-Story-Edit-Revision"] == "5"
    assert moved.json()["project"]["clips"][0][field] == 0.7
    proven(s, second.headers["etag"], fresh, saved, moved)


@pytest.mark.parametrize("damage", ["missing", "link", "identity", "parent", "body"])
def test_setting_return_requires_proved_departure_and_return(studio, damage):
    s = studio
    base = s.create()["If-Match"]
    first = send(s, base, gesture(), "owner")
    send(s, first.headers["etag"], gesture("gain", 0.4, 0.375, baseRevision=2), "owner")
    with catalog.connect(s.path) as db:
        if damage == "missing":
            db.execute("DELETE FROM timeline_edits WHERE revision=2")
        elif damage == "link":
            db.execute("DELETE FROM version_audio WHERE revision=1")
        elif damage == "identity":
            db.execute("UPDATE timeline_edits SET edit_id='not-the-receipt' WHERE revision=3")
        elif damage == "parent":
            db.execute("UPDATE timeline_edits SET parent_etag=? WHERE revision=3", (base,))
        elif damage == "body":
            db.execute("UPDATE story_versions SET body=x'00' WHERE revision=2")
    ordinary(s, base, gesture(after=0.6), **{RECOVER: "1"})


def test_two_settings_queue_uses_original_parent_after_peer_reset(studio):
    s = studio
    s.doc["project"]["clips"][0].update(gain=0.4, fadeIn=0)
    tag = s.create()["If-Match"]
    first = send(s, tag, gesture("gain", 0.4, 0.6))
    second = send(s, first.headers["etag"], gesture("fadeIn", 0, 0.3, baseRevision=2))
    reset = send(s, second.headers["etag"], gesture("fadeIn", 0.3, 0, baseRevision=3))
    gain = conflict(s, tag, gesture("gain", 0.4, 0.7), kind="setting")
    assert gain.content == reset.content
    picked = send(s, gain.headers["etag"], gesture("gain", 0.6, 0.7, baseRevision=4))
    # Following the fresh replacement tag would acknowledge the same-login
    # peer's edits. The original pending gesture keeps its own parent.
    compared = conflict(s, tag, gesture("fadeIn", 0, 0.2), kind="setting-return")
    assert compared.content == picked.content
    moved = send(s, tag, gesture("move", 3, 5, clipId="clip-2"))
    line, bed = moved.json()["project"]["clips"]
    assert (line["gain"], line["fadeIn"], bed["start"]) == (0.7, 0, 5)


def test_returned_setting_is_relative_to_exact_replacement_base(studio):
    s = studio
    base = s.create()["If-Match"]
    first = send(s, base, gesture(), "owner")
    original = gesture(after=0.6)
    parent = conflict(s, base, original, kind="setting").headers["etag"]
    replacement = gesture("gain", 0.4, 0.6, baseRevision=2)
    second = send(s, first.headers["etag"], gesture("gain", 0.4, 0.375, baseRevision=2), "owner")
    conflict(s, base, original, kind="setting-return")
    conflict(s, parent, replacement, kind="setting")
    send(s, second.headers["etag"], gesture("gain", 0.375, 0.4, baseRevision=3), "owner")
    conflict(s, base, original, kind="setting")
    conflict(s, parent, replacement, kind="setting-return")
