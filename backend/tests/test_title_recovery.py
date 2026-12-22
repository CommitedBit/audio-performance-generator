"""A title change must neither lose nor duplicate a pending timeline gesture."""
from __future__ import annotations

from functools import partial

import pytest
from fastapi.testclient import TestClient
from test_edit_merge import BASE, gesture
from test_edit_merge import send as send_edit
from test_edit_recovery import COMMITTED, RECOVER
from test_edit_recovery import recover as recover_edit
from test_story_documents import ORIGIN, SCOPED, TITLE, URL, submit
from test_story_documents import studio as studio

from app import catalog, gateway, story_documents, story_format, versions

TITLE_TAG = "X-Story-Title-ETag"
TITLE_MERGE = "X-Story-Title-Merge"
send = partial(send_edit, **{TITLE_MERGE: "1"})
recover = partial(recover_edit, **{TITLE_MERGE: "1"})


def rename(s, name):
    current = s.send("owner")
    fields = {"title": name, "previousTitle": current.json()["project"]["name"],
              "revision": current.headers["etag"].split("-")[0][1:]}
    reply = s.send("owner", "POST", TITLE, fields, {"If-Match": current.headers["etag"]})
    assert reply.status_code == 200
    return reply.headers["etag"]


@pytest.mark.parametrize("lost", [False, True], ids=["failed-dispatch", "lost-reply"])
@pytest.mark.parametrize("names", [("Evening",), ("Dawn", "The Harbor", "Evening")])
def test_pending_move_survives_owner_renames_exactly_once(studio, names, lost):
    s = studio
    s.doc["project"]["clips"][0].update(label="Bed", start=0.6)
    tag = s.create()["If-Match"]
    edit = gesture("move", 0.6, 0.8)
    if lost:
        original = send(s, tag, edit)
    for name in names:
        renamed = rename(s, name)
    reply = recover(s, tag, edit)
    assert reply.headers[TITLE_TAG] == reply.headers["etag"]
    latest = len(names) + 2
    assert reply.headers["etag"].startswith(f'"{latest}-')
    assert reply.headers["X-Story-Edit-Revision"] == str(2 if lost else latest)
    if lost:
        assert reply.headers[COMMITTED] == original.headers["etag"]
        assert reply.headers["etag"] == renamed
    else:
        assert COMMITTED not in reply.headers
    s.doc["project"]["name"] = names[-1]
    s.doc["project"]["clips"][0]["start"] = 0.8
    assert reply.json() == s.doc == s.send("viewer").json()
    before = s.path.read_bytes()
    again = recover(s, tag, edit)
    assert again.headers[TITLE_TAG] == reply.headers["etag"]
    assert again.content == reply.content and again.headers["etag"] == reply.headers["etag"]
    assert s.path.read_bytes() == before
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT COUNT(*) FROM timeline_edits WHERE edit_id=?", (edit["editId"],)).fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM version_audio").fetchone()[0] == latest - 1
        assert [r[0] for r in db.execute("SELECT revision FROM story_versions ORDER BY revision")] == list(range(1, latest))


def test_recovery_proves_a_merged_move_across_titles_and_an_independent_edit(studio):
    s = studio
    tag = s.create()["If-Match"]
    rename(s, "Day")
    move = gesture("move", 0.25, 0.8)
    saved = send(s, tag, move)
    assert saved.headers[TITLE_TAG] == saved.headers["etag"]
    rename(s, "Evening")
    gain = send(s, saved.headers["etag"], gesture())
    rename(s, "Night")
    result = recover(s, tag, move)
    assert result.headers[TITLE_TAG] == result.headers["etag"]
    assert result.headers[COMMITTED] == saved.headers["etag"]
    assert result.json()["project"]["name"] == "Night"
    assert result.json()["project"]["clips"] == gain.json()["project"]["clips"]


@pytest.mark.parametrize("damage", [
    "DELETE FROM timeline_edits WHERE revision=2",
    "UPDATE timeline_edits SET intent=x'00' WHERE revision=2",
    "UPDATE timeline_edits SET parent_etag='wrong' WHERE revision=2",
    "UPDATE timeline_edits SET actor_id=(SELECT account_id FROM memberships WHERE role='editor') WHERE revision=2",
    "DELETE FROM version_audio WHERE revision=1",
    "UPDATE story_versions SET body=x'00' WHERE revision=2",
])
def test_title_recovery_needs_complete_verified_history(studio, damage):
    s = studio
    tag = s.create()["If-Match"]
    rename(s, "Day")
    rename(s, "Night")
    with catalog.connect(s.path) as db:
        db.execute(damage)
    before = s.path.read_bytes()
    recover(s, tag, gesture("move", 0.25, 0.8), 412)
    assert s.path.read_bytes() == before


@pytest.mark.parametrize("change", ["title", "label", "none"])
def test_unreceipted_whole_story_write_cannot_become_a_rename(studio, change):
    s = studio
    tag = s.create()["If-Match"]
    renamed = rename(s, "Day")
    story = s.send("owner").json()
    if change == "title":
        story["project"]["name"] = "Evening"
    if change == "label":
        story["project"]["clips"][0]["label"] = "Changed"
    assert s.send("owner", "PUT", URL, story, {"If-Match": renamed}).status_code == 200
    rename(s, "Night")
    before = s.path.read_bytes()
    recover(s, tag, gesture("move", 0.25, 0.8), 412)
    assert s.path.read_bytes() == before


def test_rename_is_never_a_local_acknowledgement_or_a_conflict_resolution(studio):
    s = studio
    tag = s.create()["If-Match"]
    first = send(s, tag, gesture("move", 0.25, 1), "owner")
    renamed = rename(s, "Day")
    move = gesture("move", 0.25, 0.8)
    before = s.path.read_bytes()
    assert submit(s, {"If-Match": renamed}, gesture(), "owner").status_code == 412
    assert submit(s, {BASE: renamed}, gesture(), "owner").status_code == 412
    conflict = submit(s, {BASE: tag, RECOVER: "1", TITLE_MERGE: "1"}, move)
    assert conflict.status_code == 412 and conflict.headers.get("X-Story-Conflict") == "move"
    assert conflict.headers[TITLE_TAG] == renamed
    assert conflict.json()["project"]["clips"] == first.json()["project"]["clips"]
    assert s.path.read_bytes() == before


@pytest.mark.parametrize("lost", [False, True])
def test_rename_does_not_restore_editor_access(studio, lost):
    s = studio
    tag = s.create()["If-Match"]
    move = gesture("move", 0.25, 0.8)
    if lost:
        send(s, tag, move)
    rename(s, "Day")
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM memberships WHERE role='editor'")
    before = s.path.read_bytes()
    recover(s, tag, move, 403)
    assert s.path.read_bytes() == before


def test_title_header_requires_verified_change_after_submitted_parent(studio):
    s = studio
    base = s.create()["If-Match"]
    edit = gesture()
    assert TITLE_TAG not in send(s, base, edit).headers
    renamed = rename(s, "Day")
    # A duplicate without the recovery request only checks the receipt's identity.
    assert TITLE_TAG not in send(s, base, edit).headers
    assert TITLE_TAG not in send(s, renamed, gesture("move", 0.25, 1, baseRevision=3)).headers
    assert TITLE_TAG not in recover(s, base, gesture("move", 2, 1), 412).headers


def test_updated_digest_cannot_hide_unknown_content_in_a_rename(studio):
    s = studio
    tag = s.create()["If-Match"]
    rename(s, "Day")
    story = s.send("owner").json()
    story["project"]["clips"][0]["label"] = "Changed"
    raw = story_format.encode(story)
    with catalog.connect(s.path) as db:
        db.execute("UPDATE story_documents SET body=?", (raw,))
        db.execute("UPDATE timeline_edits SET intent=?", (story_documents._etag(raw, 2).encode(),))
    before = s.path.read_bytes()
    recover(s, tag, gesture("move", 0.25, 0.8), 412)
    assert s.path.read_bytes() == before


def test_head_receipt_alone_cannot_attest_to_an_earlier_rename(studio):
    s = studio
    base = s.create()["If-Match"]
    rename(s, "Day")
    edit = gesture()
    saved = send(s, base, edit)
    with catalog.connect(s.path) as db:
        db.execute("DELETE FROM version_audio WHERE revision=1")
    before = s.path.read_bytes()
    assert TITLE_TAG not in recover(s, base, edit, 412).headers
    assert s.send("owner").content == saved.content and s.path.read_bytes() == before


@pytest.mark.parametrize("studio", [{"target": 15}], indirect=True)
def test_rename_before_receipt_storage_still_preserves_versions(studio):
    s = studio
    s.create()
    original = s.send("owner")
    assert rename(s, "Day") == s.send("owner").headers["etag"]
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT body FROM story_versions WHERE revision=1").fetchone()[0] == original.content


@pytest.mark.parametrize("rename_first", [True, False])
@pytest.mark.parametrize("damaged", [True, False])
def test_initial_merge_and_retry_verify_receipts_on_both_sides_of_title(studio, rename_first, damaged):
    s = studio
    base = s.create()["If-Match"]
    if rename_first:
        renamed = rename(s, "Night")
        send(s, renamed, gesture(baseRevision=2), "owner")
    else:
        send(s, base, gesture(), "owner")
        rename(s, "Night")
    if damaged:
        # Remove the link checked by the gain receipt, leaving the
        # rename's own precondition and both snapshot digests intact.
        with catalog.connect(s.path) as db:
            db.execute("DELETE FROM version_audio WHERE revision=?", (2 if rename_first else 1,))
    move = gesture("move", 0.25, 0.8)
    before = s.path.read_bytes()
    status = 412 if damaged else 200
    initial = send(s, base, move, status=status)
    after = s.path.read_bytes()
    retry = recover(s, base, move, status)
    assert s.path.read_bytes() == after
    if damaged:
        assert before == after and TITLE_TAG not in initial.headers and TITLE_TAG not in retry.headers
    else:
        assert initial.headers[TITLE_TAG] == retry.headers[TITLE_TAG] == initial.headers["etag"]
        assert initial.headers["X-Story-Edit-Revision"] == retry.headers["X-Story-Edit-Revision"] == "4"
        assert initial.content == retry.content


@pytest.mark.parametrize("lost", [False, True])
def test_cached_editor_cannot_cross_rename_until_upgraded(studio, lost):
    s = studio
    tag = s.create()["If-Match"]
    move = gesture("move", 0.25, 1)
    if lost:
        original = send_edit(s, tag, move)
    renamed = rename(s, "Night")
    before = s.path.read_bytes()
    if lost:
        # Ordinary duplicate lookup still returns the latest story, without
        # certifying the intervening title or submitting a new edit.
        duplicate = send_edit(s, tag, move)
        assert duplicate.headers["etag"] == renamed and TITLE_TAG not in duplicate.headers
    else:
        send_edit(s, tag, move, status=412)
    recover_edit(s, tag, move, 412)
    assert s.path.read_bytes() == before
    upgraded = recover(s, tag, move)
    assert upgraded.headers[TITLE_TAG] == upgraded.headers["etag"]
    assert upgraded.headers["X-Story-Edit-Revision"] == ("2" if lost else "3")
    if lost:
        assert upgraded.headers[COMMITTED] == original.headers["etag"]
    assert upgraded.json()["project"]["name"] == "Night"


def test_cached_editor_cannot_compare_unrecognized_rename(studio):
    s = studio
    tag = s.create()["If-Match"]
    send_edit(s, tag, gesture(), "owner")
    renamed = rename(s, "Night")
    before = s.path.read_bytes()
    edit = gesture(after=0.7)
    send_edit(s, tag, edit, status=412)
    reply = submit(s, {BASE: tag, TITLE_MERGE: "1"}, edit)
    assert reply.status_code == 412 and reply.headers["X-Story-Conflict"] == "setting"
    assert reply.headers[TITLE_TAG] == renamed
    assert s.path.read_bytes() == before


def test_title_merge_requires_one_exact_opt_in_and_merge_parent(studio):
    s = studio
    tag = s.create()["If-Match"]
    edit = gesture()
    before = s.path.read_bytes()
    headers = {"Origin": ORIGIN, **s.cookies["editor"], **SCOPED, "X-Story-Account": s.ids["editor"]}
    with TestClient(gateway.app, root_path="/api", base_url=ORIGIN) as client:
        for extra in (
            [(BASE, tag), (TITLE_MERGE, "1"), (TITLE_MERGE, "1")],
            [(BASE, tag), (TITLE_MERGE, "0")],
            [(BASE, tag), (TITLE_MERGE, "1, 1")],
            [("If-Match", tag), (TITLE_MERGE, "1")],
        ):
            reply = client.post(URL + "/edits", headers=[*headers.items(), *extra], json=edit)
            assert reply.status_code == 412 and set(reply.json()) == {"detail"}
            assert TITLE_TAG not in reply.headers
    assert s.path.read_bytes() == before


@pytest.mark.parametrize("age,named", [(30 * 86400 - 1, False), (30 * 86400, False), (30 * 86400, True)])
def test_rename_merge_must_outlive_pruning_in_the_same_write(studio, monkeypatch, age, named):
    s = studio
    now = 1_800_000_000
    monkeypatch.setattr(versions, "now", lambda: now)
    tag = s.create()["If-Match"]
    move = gesture("move", 0.25, 1)
    if named:
        with catalog.connect(s.path) as db:
            versions.set_name(db, move["projectId"], 1, tag, "First cut", None)
    renamed = rename(s, "Night")
    now += age
    before = s.path.read_bytes()
    if age == 30 * 86400 and not named:
        for _ in range(2):
            reply = recover(s, tag, move, 412)
            assert TITLE_TAG not in reply.headers and s.path.read_bytes() == before
        assert s.send("owner").headers["etag"] == renamed
        return
    saved = recover(s, tag, move)
    assert saved.headers[TITLE_TAG] == saved.headers["etag"]
    retry = recover(s, tag, move)
    assert retry.headers["etag"] == saved.headers["etag"] and retry.content == saved.content
    following = recover(s, saved.headers["etag"], gesture())
    assert following.headers["X-Story-Edit-Revision"] == "4"
    assert following.json()["project"]["name"] == "Night"
    assert recover(s, tag, move).headers[COMMITTED] == saved.headers["etag"]


@pytest.mark.parametrize("rename_after_base", [True, False])
def test_merge_needs_history_before_named_base_if_crossed_by_another_edit(studio, monkeypatch, rename_after_base):
    s = studio
    now = 1_800_000_000
    monkeypatch.setattr(versions, "now", lambda: now)
    base = s.create()["If-Match"]
    move = gesture("move", 0.25, 1, baseRevision=2)
    first = send(s, base, gesture(), "owner")
    tag = first.headers["etag"]
    second = send(s, base, gesture("fadeIn", 1.5, 0.5), "owner")
    with catalog.connect(s.path) as db:
        versions.set_name(db, move["projectId"], 2, tag, "Second", None)
        if rename_after_base:
            versions.set_name(db, move["projectId"], 3, second.headers["etag"], "Third", None)
    if rename_after_base:
        rename(s, "Night")
    now += 30 * 86400
    before = s.path.read_bytes()
    # The fade receipt depends on the original unnamed snapshot.
    recover(s, tag, move, 412)
    assert s.path.read_bytes() == before


def test_unnamed_ancestor_of_a_merged_receipt_must_survive_pruning(studio, monkeypatch):
    s = studio
    now = 1_800_000_000
    monkeypatch.setattr(versions, "now", lambda: now)
    base = s.create()["If-Match"]
    second = rename(s, "Dusk")
    third = send(s, base, gesture("fadeIn", 1.5, 0.5), "owner").headers["etag"]
    move = gesture("move", 0.25, 1, baseRevision=3)
    with catalog.connect(s.path) as db:
        versions.set_name(db, move["projectId"], 2, second, "Second", None)
        versions.set_name(db, move["projectId"], 3, third, "Third", None)
    send(s, second, gesture(baseRevision=2), "owner")
    now += 30 * 86400
    before = s.path.read_bytes()
    # Retrying after another commit traverses the gain's parent, then
    # the fade's parent. Losing the latter would strand this receipt.
    recover(s, third, move, 412)
    assert s.path.read_bytes() == before
