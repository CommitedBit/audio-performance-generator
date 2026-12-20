"""Reconciliation subtracts authority from a disposable recovery copy."""
from __future__ import annotations

import shutil
import sqlite3
from types import SimpleNamespace
from uuid import uuid4

import pytest
from test_mix_approvals import SHA, TAG, WAV

from app import catalog, lifecycle, purge, records, recovery_removals, roles

EMPTY = dict.fromkeys((
    "deletedProjects", "newTombstones", "suspendedProjects", "memberships",
    "editorGrants", "voiceGrants", "mixes", "uncertainProjects",
), 0)


def _approve(db, project, actor):
    db.execute("INSERT INTO approved_mixes VALUES (?,?,?,?,?,?)", (project, actor, uuid4().hex, TAG, SHA, WAV))


@pytest.fixture
def site(tmp_path):
    path = tmp_path / "restored.db"
    later = tmp_path / "surviving.db"
    catalog.migrate(path)
    with catalog.connect(path) as db:
        owner, editor, other = [records.create_account(db, name) for name in ("owner", "editor", "other")]
        db.execute("INSERT INTO credentials VALUES (?,'owner',?,?,1)", (owner, bytes(16), bytes(32)))
        db.execute("INSERT INTO sessions VALUES (?,?,1)", (b"local", owner))
        records.create_device(db, owner)
        sample = records.register_media(db, other, "voice", "sample")
        take = records.register_media(db, editor, "audio", "line")
        for story in ("one", "copy"):
            records.create_project(db, owner, story, project_id=story)
            db.execute("INSERT INTO project_audio VALUES (?,?)", (story, take))
            db.execute("INSERT INTO memberships VALUES (?,?,'editor')", (story, editor))
            db.execute("INSERT INTO editor_grants VALUES (?,?,'offline',?)", (story, editor, owner))
            db.execute("INSERT INTO voice_grants VALUES (?,?,?,?)", (story, editor, sample, other))
            db.execute("INSERT INTO drafts VALUES (?,?,'voice','d',1,'draft','','',NULL)", (editor, story))
            _approve(db, story, owner)
        db.execute("INSERT INTO private_takes VALUES (?,'one')", (take,))
        db.execute("INSERT INTO deleted_projects VALUES ('old',1)")
    shutil.copyfile(path, later)
    return SimpleNamespace(path=path, later=later, owner=owner, editor=editor, other=other, take=take)


def _apply(s, **expected):
    original = s.later.read_bytes()
    with catalog.connect(s.path) as db, catalog.connect(s.later, read_only=True) as later:
        identity = {t: list(db.execute(f"SELECT * FROM {t}")) for t in ("devices", "credentials", "sessions")}
        assert recovery_removals.apply(db, later) == {**EMPTY, **expected}
        for table, rows in identity.items():
            assert list(db.execute(f"SELECT * FROM {table}")) == rows
        assert not db.execute("PRAGMA foreign_key_check").fetchone()
    with catalog.connect(s.path) as db, catalog.connect(s.later, read_only=True) as later:
        before = db.total_changes
        assert recovery_removals.apply(db, later) == {**EMPTY, "uncertainProjects": expected.get("uncertainProjects", 0)}
        assert db.total_changes == before
    assert s.later.read_bytes() == original


@pytest.mark.parametrize("old", ["active", "archive", "trash"])
def test_explicit_removals_preserve_timestamp_and_independent_copy(site, old):
    s = site
    if old != "active":
        with catalog.connect(s.path) as db:
            lifecycle.change(db, s.owner, "one", old, 0)
    with catalog.connect(s.later) as db:
        lifecycle.change(db, s.owner, "one", "trash", 0)
        purge.delete(db, s.owner, "one", 1)
        db.execute("UPDATE deleted_projects SET deleted_at=123 WHERE project_id='one'")
        db.execute("INSERT INTO deleted_projects VALUES ('created-later',456)")
    _apply(s, deletedProjects=1, newTombstones=2, memberships=1, editorGrants=1, voiceGrants=1, mixes=1)
    with catalog.connect(s.path) as db:
        assert dict(db.execute("SELECT * FROM deleted_projects")) == {"one": 123, "created-later": 456, "old": 1}
        assert dict(db.execute("SELECT project_id,media_id FROM project_audio")) == {"copy": s.take}
        assert db.execute("SELECT media_id FROM retired_takes").fetchone()[0] == s.take
        assert db.execute("SELECT project_id FROM drafts").fetchone()[0] == "copy"
        assert db.execute("SELECT project_id FROM approved_mixes").fetchone()[0] == "copy"
        with pytest.raises(sqlite3.IntegrityError):
            records.create_project(db, s.owner, "New", project_id="created-later")


def test_keep_trash_without_resuming_previously_suspended_projects(site):
    s = site
    with catalog.connect(s.path) as db:
        lifecycle.change(db, s.owner, "copy", "trash", 0)
    with catalog.connect(s.later) as db:
        for n, step in enumerate(("archive", "unarchive", "trash")):
            lifecycle.change(db, s.owner, "one", step, n)
    _apply(s, suspendedProjects=1)
    with catalog.connect(s.path) as db:
        assert lifecycle.state(db, "one") == ("trash", 3)
        assert lifecycle.state(db, "copy") == ("trash", 1)
        with pytest.raises(PermissionError):
            roles.require(db, s.editor, "one", "readTimeline")


def test_new_access_is_ignored_and_changed_or_missing_membership_cascades(site):
    s = site
    with catalog.connect(s.later) as db:
        db.execute("DELETE FROM memberships WHERE project_id='one'")
        db.execute("UPDATE memberships SET role='viewer' WHERE project_id='copy'")
        db.execute("INSERT INTO memberships VALUES ('one',?,'listener')", (s.other,))
        records.create_project(db, s.other, "Later", project_id="unrelated")
    _apply(s, memberships=2, editorGrants=2, voiceGrants=2)
    with catalog.connect(s.path) as db:
        assert not db.execute("SELECT 1 FROM memberships").fetchone()
        assert not db.execute("SELECT 1 FROM projects WHERE id='unrelated'").fetchone()
        assert db.execute("SELECT count(*) FROM drafts").fetchone()[0] == 2


def test_removed_grants_and_withdrawn_or_identically_reapproved_mix(site):
    s = site
    with catalog.connect(s.later) as db:
        db.execute("DELETE FROM editor_grants WHERE project_id='one'")
        db.execute("INSERT INTO editor_grants VALUES ('one',?,'approveMix',?)", (s.editor, s.owner))
        db.execute("DELETE FROM voice_grants WHERE project_id='copy'")
        db.execute("DELETE FROM approved_mixes")
        _approve(db, "copy", s.owner)
    _apply(s, editorGrants=1, voiceGrants=1, mixes=2)
    with catalog.connect(s.path) as db:
        assert dict(db.execute("SELECT project_id, permission FROM editor_grants")) == {"copy": "offline"}
        assert db.execute("SELECT project_id FROM voice_grants").fetchone()[0] == "one"


@pytest.mark.parametrize("change", ["owner", "missing", "none"])
def test_uncertain_projects_lose_sharing_not_content(site, change):
    s = site
    if change == "none":
        with catalog.connect(s.path) as db:
            for n in (2, 0):
                assert recovery_removals.apply(db, None) == {
                    **EMPTY, "uncertainProjects": 2, "memberships": n, "editorGrants": n, "voiceGrants": n, "mixes": n,
                }
    elif change == "owner":
        with catalog.connect(s.later) as db:
            db.execute("UPDATE projects SET owner_id=? WHERE id='one'", (s.other,))
        _apply(s, uncertainProjects=1, memberships=1, editorGrants=1, voiceGrants=1, mixes=1)
    else:
        with catalog.connect(s.path) as db:
            records.create_project(db, s.owner, "Uncertain", project_id="uncertain")
            db.execute("INSERT INTO memberships VALUES ('uncertain',?,'listener')", (s.other,))
            _approve(db, "uncertain", s.owner)
        _apply(s, uncertainProjects=1, memberships=1, mixes=1)
    with catalog.connect(s.path) as db:
        assert db.execute("SELECT count(*) FROM drafts").fetchone()[0] == 2
        assert db.execute("SELECT owner_id FROM projects WHERE id='one'").fetchone()[0] == s.owner
        assert not records.deleted(db, "one")


def test_grants_and_mix_must_still_have_the_same_authority_and_binding(site):
    s = site
    with catalog.connect(s.later) as db:
        db.execute("UPDATE editor_grants SET grantor_id=? WHERE project_id='one'", (s.other,))
        db.execute("UPDATE media SET source_id='replaced' WHERE kind='voice'")
        db.execute("UPDATE approved_mixes SET actor_id=? WHERE project_id='copy'", (s.other,))
        db.execute("UPDATE approved_mixes SET sha256=? WHERE project_id='one'", ("0" * 64,))
    _apply(s, editorGrants=1, voiceGrants=2, mixes=2)


def test_reconciliation_uses_the_callers_transaction(site):
    s = site
    with catalog.connect(s.later) as db:
        db.execute("DELETE FROM memberships")
        db.execute("INSERT INTO deleted_projects VALUES ('missing',123)")
    before = s.path.read_bytes()
    with pytest.raises(RuntimeError, match="abort"), catalog.connect(s.path) as db, catalog.connect(s.later, read_only=True) as later:
        assert recovery_removals.apply(db, later) == {
            **EMPTY, "newTombstones": 1, "memberships": 2, "editorGrants": 2, "voiceGrants": 2,
        }
        assert records.deleted(db, "missing")
        raise RuntimeError("abort")
    assert s.path.read_bytes() == before


def test_same_role_for_a_changed_account_or_different_voice_authority(site):
    s = site
    with catalog.connect(s.later) as db:
        db.execute("UPDATE voice_grants SET grantor_id=? WHERE project_id='one'", (s.owner,))
        db.execute("UPDATE credentials SET salt=?", (b"x" * 16,))
        db.execute("UPDATE approved_mixes SET version=? WHERE project_id='copy'", ('"2-' + "a" * 64 + '"',))
    _apply(s, voiceGrants=1, mixes=1)
    with catalog.connect(s.later) as db:
        db.execute("UPDATE accounts SET kind='guest' WHERE id=?", (s.editor,))
    _apply(s, memberships=2, editorGrants=2, voiceGrants=1)


def test_contradictory_live_project_and_deletion_marker_fail_closed(site):
    s = site
    with catalog.connect(s.later) as db:
        db.execute("INSERT INTO deleted_projects VALUES ('one',123)")
    before = s.path.read_bytes()
    with pytest.raises(catalog.CatalogError), catalog.connect(s.path) as db, catalog.connect(s.later, read_only=True) as later:
        recovery_removals.apply(db, later)
    assert s.path.read_bytes() == before
