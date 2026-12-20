"""Archive keeps sharing. Trash suspends all roles until the current Owner restores the project."""
from __future__ import annotations

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from test_grants import story as story
from test_mix_approvals import SHA, TAG, WAV
from test_mix_approvals import studio as studio
from test_versions import replace
from test_versions import saved as saved

from app import catalog, grants, lifecycle, mix_approvals, records, roles, story_documents, versions


def test_archive_keeps_rights_and_trash_only_suspends_them(story):
    s = story
    with catalog.connect(s.path) as db:
        reader = records.create_account(db, "Reader")
        listener = records.create_account(db, "Listener", kind="guest")
        db.executemany("INSERT INTO memberships VALUES (?,?,?)",
                       [(s.first, reader, "viewer"), (s.first, listener, "listener")])
        grants.change(db, s.owner, s.first, account_id=s.editor, permission="offline", enabled=True)
        grants.change(db, s.singer, s.first, account_id=s.editor, permission="voice",
                      voice_id=s.voice, enabled=True)
        people = [(s.owner, "owner"), (s.editor, "editor"), (s.guest, "editor"),
                  (reader, "viewer"), (listener, "listener")]
        permissions = grants.effective(db, s.editor, s.first)
        assert lifecycle.state(db, s.first) == ("active", 0)
        assert not db.execute("SELECT 1 FROM project_lifecycle").fetchone()
        assert lifecycle.change(db, s.owner, s.first, "archive", 0) == ("archived", 1)
        for actor, role in people:
            for action in roles.actions(role):
                assert roles.require(db, actor, s.first, action) == role
        assert grants.effective(db, s.editor, s.first) == permissions
        assert lifecycle.change(db, s.owner, s.first, "trash", 1) == ("trash", 2)
    with catalog.connect(s.path) as db:
        assert lifecycle.state(db, s.other) == ("active", 0)
        assert roles.require(db, s.editor, s.other, "generate") == "editor"
        for actor, role in people:
            for action in roles.actions(role):
                with pytest.raises(PermissionError):
                    roles.require(db, actor, s.first, action)
        with pytest.raises(PermissionError):
            grants.effective(db, s.editor, s.first)
        with pytest.raises(PermissionError):
            roles.change(db, s.owner, s.first, account_id=s.editor, previous_role="editor", role="remove")
        assert lifecycle.change(db, s.owner, s.first, "restore", 2) == ("active", 3)
        assert grants.effective(db, s.editor, s.first) == permissions
        for actor, role in people:
            assert roles.require(db, actor, s.first, "listen") == role


def test_only_live_owner_may_change_state_even_when_trashed(story):
    s = story
    with catalog.connect(s.path) as db:
        for who in (s.editor, s.guest, s.singer):
            with pytest.raises(PermissionError):
                lifecycle.change(db, who, s.first, "archive", 0)
        with pytest.raises(PermissionError):
            lifecycle.change(db, s.owner, "missing", "archive", 0)
        lifecycle.change(db, s.owner, s.first, "trash", 0)
        db.execute("UPDATE projects SET owner_id=? WHERE id=?", (s.singer, s.first))
        with pytest.raises(PermissionError):
            lifecycle.change(db, s.owner, s.first, "restore", 1)
        assert lifecycle.change(db, s.singer, s.first, "restore", 1) == ("active", 2)


def test_transition_and_retry_guards_survive_return_to_active(story):
    s = story
    with catalog.connect(s.path) as db:
        for bad in (True, 0.0, -1, "0", None, 2**53):
            with pytest.raises(ValueError):
                lifecycle.change(db, s.owner, s.first, "archive", bad)
        for bad in (None, [], "Archive", "delete", "restore "):
            with pytest.raises(ValueError):
                lifecycle.change(db, s.owner, s.first, bad, 0)
        for action in ("unarchive", "restore"):
            with pytest.raises(lifecycle.Conflict):
                lifecycle.change(db, s.owner, s.first, action, 0)
        lifecycle.change(db, s.owner, s.first, "archive", 0)
        for action in ("archive", "restore"):
            with pytest.raises(lifecycle.Conflict):
                lifecycle.change(db, s.owner, s.first, action, 1)
        assert lifecycle.change(db, s.owner, s.first, "unarchive", 1) == ("active", 2)
    with catalog.connect(s.path) as db:
        with pytest.raises(lifecycle.Conflict):
            lifecycle.change(db, s.owner, s.first, "archive", 0)
        with pytest.raises(lifecycle.Conflict):
            lifecycle.change(db, s.owner, s.first, "trash", 3)
        lifecycle.change(db, s.owner, s.first, "trash", 2)
        for action in ("archive", "unarchive", "trash"):
            with pytest.raises(lifecycle.Conflict):
                lifecycle.change(db, s.owner, s.first, action, 3)
        lifecycle.change(db, s.owner, s.first, "restore", 3)
        with pytest.raises(lifecycle.Conflict):
            lifecycle.change(db, s.owner, s.first, "trash", 2)
        assert lifecycle.state(db, s.first) == ("active", 4)


def test_legacy_defaults_and_parked_trash_remain_enforced(tmp_path):
    path = tmp_path / "story.db"
    catalog.migrate(path, 18)
    with catalog.connect(path) as db:
        owner = records.create_account(db, "Owner")
        project = records.create_project(db, owner, "Story")
        assert lifecycle.table(db) is None
        assert lifecycle.state(db, project) == ("active", 0)
        assert roles.require(db, owner, project, "listen") == "owner"
        with pytest.raises(catalog.CatalogError):
            lifecycle.change(db, owner, project, "archive", 0)
    catalog.migrate(path)
    with catalog.connect(path) as db:
        assert lifecycle.table(db) == "project_lifecycle"
        lifecycle.change(db, owner, project, "trash", 0)
    for level in (18, 9, 3, 0, 18, 19):
        catalog.migrate(path, level)
        if level == 0:
            continue
        with catalog.connect(path) as db:
            expected = "project_lifecycle" if level == 19 else "_saved_v19_project_lifecycle"
            assert lifecycle.table(db) == expected
            assert lifecycle.state(db, project) == ("trash", 1)
            with pytest.raises(PermissionError):
                roles.require(db, owner, project, "listen")
            if level < 19:
                with pytest.raises(catalog.CatalogError):
                    lifecycle.change(db, owner, project, "restore", 1)
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
    with catalog.connect(path) as db:
        assert lifecycle.change(db, owner, project, "restore", 1) == ("active", 2)


def test_abort_and_two_devices_share_one_transition(story):
    s = story
    with pytest.raises(RuntimeError, match="interrupted"), catalog.connect(s.path) as db:
        lifecycle.change(db, s.owner, s.first, "trash", 0)
        raise RuntimeError("interrupted")
    gate = Barrier(2)

    def attempt(action):
        gate.wait(timeout=5)
        try:
            with catalog.connect(s.path) as db:
                return lifecycle.change(db, s.owner, s.first, action, 0)
        except lifecycle.Conflict:
            return None

    with ThreadPoolExecutor(2) as pool:
        replies = list(pool.map(attempt, ["archive", "trash"]))
    assert replies.count(None) == 1
    with catalog.connect(s.path) as db:
        state = lifecycle.state(db, s.first)
        assert state in replies and state[1] == 1


def test_named_recording_and_listener_approval_survive_months_in_trash(saved):
    s = saved
    with catalog.connect(s.path) as db:
        versions.set_name(db, "p", 1, s.tag, "Original", None)
        later = replace(db, s)
        db.execute("INSERT INTO approved_mixes VALUES (?,?,?,?,?,?)", ("p", s.actor, "a" * 32, s.tag, SHA, WAV))
        activity = tuple(db.execute("SELECT * FROM project_activity").fetchone())
        lifecycle.change(db, s.actor, "p", "trash", 0)
    s.clock.now += 180 * 86400
    with catalog.connect(s.path) as db:
        with pytest.raises(PermissionError):
            story_documents.open_story(db, s.actor, "p")
        assert lifecycle.state(db, "p") == ("trash", 1)
        lifecycle.change(db, s.actor, "p", "restore", 1)
        assert tuple(db.execute("SELECT * FROM project_activity").fetchone()) == activity
        assert story_documents.open_story(db, s.actor, "p")[1] == later
        assert versions.list_versions(db, "p")["versions"][-1]["name"] == "Original"
        _, tag, pins = versions.snapshot(db, "p", 1)
        assert tag == s.tag and db.execute("SELECT wav FROM approved_mixes").fetchone()[0] == WAV
    assert pins[s.source].verify() == pins[s.source].pin


def test_storage_constraints_and_corruption_fail_closed(story):
    s = story
    with catalog.connect(s.path) as db:
        for invalid in [("hidden", 1), ("trash", 0), ("active", 2**53), ("archived", 1.5)]:
            with pytest.raises(sqlite3.IntegrityError):
                db.execute("INSERT INTO project_lifecycle VALUES (?,?,?)", (s.first, *invalid))
        db.execute("PRAGMA ignore_check_constraints=ON")
        db.execute("INSERT INTO project_lifecycle VALUES (?,?,?)", (s.first, "invalid", 1))
        with pytest.raises(catalog.CatalogError):
            roles.require(db, s.owner, s.first, "listen")


def test_trash_expires_all_pending_choices_only_on_that_project(studio):
    s = studio
    with catalog.connect(s.path) as db:
        first = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        mix_approvals.approve(db, s.owner, s.project, s.token, first, TAG, SHA)
        mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        guest = mix_approvals.preview(db, s.editor, s.project, s.guest, TAG, WAV)
        other = mix_approvals.preview(db, s.owner, s.other, s.token, TAG, WAV)
        lifecycle.change(db, s.owner, s.project, "archive", 0)
        assert db.execute("SELECT count(*) FROM mix_previews").fetchone()[0] == 3
    with pytest.raises(RuntimeError, match="interrupted"), catalog.connect(s.path) as db:
        lifecycle.change(db, s.owner, s.project, "trash", 1)
        assert [r[0] for r in db.execute("SELECT id FROM mix_previews")] == [other]
        raise RuntimeError("interrupted")
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT count(*) FROM mix_previews").fetchone()[0] == 3
        lifecycle.change(db, s.owner, s.project, "trash", 1)
        lifecycle.change(db, s.owner, s.project, "restore", 2)
        with pytest.raises(mix_approvals.Conflict):
            mix_approvals.approve(db, s.editor, s.project, s.guest, guest, TAG, SHA)
        assert mix_approvals.fetch_audio(db, s.project) == (first, SHA, WAV)
        assert [r[0] for r in db.execute("SELECT id FROM mix_previews")] == [other]
