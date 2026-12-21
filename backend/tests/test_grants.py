"""Permissions are independent and bound to the current project, account and sample owner."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace

import pytest

from app import grants, records
from app.catalog import connect, migrate

EMPTY = {"approveMix": False, "offline": False, "copy": False, "voices": []}
PROJECT = ("approveMix", "offline", "copy")


@pytest.fixture
def story(tmp_path):
    path = tmp_path / "catalog.db"
    migrate(path)
    with connect(path) as db:
        owner = records.create_account(db, "Owner")
        editor = records.create_account(db, "Editor")
        guest = records.create_account(db, "Guest", kind="guest")
        singer = records.create_account(db, "Sample owner")
        first = records.create_project(db, owner, "First")
        other = records.create_project(db, owner, "Other")
        db.executemany(
            "INSERT INTO memberships (project_id, account_id, role) VALUES (?, ?, 'editor')",
            [(project, actor) for project in (first, other) for actor in (editor, guest)],
        )
        voice = records.register_media(db, singer, "voice", "private-sample")
    return SimpleNamespace(
        path=path, owner=owner, editor=editor, guest=guest, singer=singer,
        first=first, other=other, voice=voice,
    )


def test_project_grants_apply_and_revoke_independently(story):
    s = story
    with connect(s.path) as db:
        assert grants.effective(db, s.owner, s.first) == {
            "approveMix": True, "offline": True, "copy": True, "voices": [],
        }
        expected = EMPTY.copy()
        assert grants.effective(db, s.editor, s.first) == expected
        for permission in PROJECT:
            grants.require(db, s.owner, s.first, permission)
            with pytest.raises(PermissionError):
                grants.require(db, s.editor, s.first, permission)
            grants.change(db, s.owner, s.other, account_id=s.editor, permission=permission, enabled=True)

        for enabled in (True, False):
            for permission in PROJECT:
                grant = {"account_id": s.editor, "permission": permission, "enabled": enabled}
                grants.change(db, s.owner, s.first, **grant)
                changes = db.total_changes
                grants.change(db, s.owner, s.first, **grant)
                assert db.total_changes == changes
                expected[permission] = enabled
                assert grants.effective(db, s.editor, s.first) == expected
                assert grants.effective(db, s.guest, s.first) == EMPTY
                if enabled:
                    grants.require(db, s.editor, s.first, permission)
                else:
                    with pytest.raises(PermissionError):
                        grants.require(db, s.editor, s.first, permission)
                grants.require(db, s.editor, s.other, permission)

        for permission in ("approveMix", "offline"):
            grants.change(db, s.owner, s.first, account_id=s.guest, permission=permission, enabled=True)
            grants.change(db, s.owner, s.first, account_id=s.editor, permission=permission, enabled=True)
            grants.change(db, s.owner, s.first, account_id=s.editor, permission=permission, enabled=False)
            grants.require(db, s.guest, s.first, permission)
        for enabled in (True, False):
            with pytest.raises(PermissionError):
                grants.change(db, s.owner, s.first, account_id=s.guest, permission="copy", enabled=enabled)
        with pytest.raises(PermissionError):
            grants.require(db, s.guest, s.first, "copy")


def test_voice_grants_need_exact_sample_owner_editor_and_project(story):
    s = story
    with connect(s.path) as db:
        own = records.register_media(db, s.owner, "voice", "owner-sample")
        records.register_media(db, s.owner, "audio", "owner-recording")
        personal = records.register_media(db, s.editor, "voice", "editor-sample")
        audio = records.register_media(db, s.singer, "audio", "private-sample")
        assert grants.effective(db, s.owner, s.first)["voices"] == [own]
        grants.require(db, s.owner, s.first, "voice", voice_id=own)
        with pytest.raises(PermissionError):
            grants.require(db, s.owner, s.first, "voice", voice_id=s.voice)
        with pytest.raises(PermissionError):
            grants.require(db, s.editor, s.first, "voice", voice_id=personal)
        for actor, sample in (
            (s.owner, s.voice), (s.singer, audio), (s.editor, s.voice), (s.singer, "0" * 32),
        ):
            with pytest.raises(PermissionError):
                grants.change(
                    db, actor, s.first, account_id=s.editor, permission="voice", voice_id=sample, enabled=True
                )
        grant = {"account_id": s.editor, "permission": "voice", "voice_id": s.voice}
        for _ in range(2):
            grants.change(db, s.singer, s.first, **grant, enabled=True)
        assert grants.effective(db, s.editor, s.first) == {**EMPTY, "voices": [s.voice]}
        for actor, project, sample in (
            (s.guest, s.first, s.voice), (s.editor, s.other, s.voice), (s.editor, s.first, own),
        ):
            with pytest.raises(PermissionError):
                grants.require(db, actor, project, "voice", voice_id=sample)
        with pytest.raises(PermissionError):
            grants.change(db, s.owner, s.first, **grant, enabled=False)
        grants.change(db, s.singer, s.other, **grant, enabled=True)
        grants.change(
            db, s.singer, s.first, account_id=s.guest, permission="voice", voice_id=s.voice, enabled=True
        )
        grants.change(
            db, s.editor, s.first, account_id=s.editor, permission="voice", voice_id=personal, enabled=True
        )
        assert grants.effective(db, s.editor, s.first)["voices"] == sorted([s.voice, personal])
        for _ in range(2):
            grants.change(db, s.singer, s.first, **grant, enabled=False)
    with connect(s.path) as db:
        with pytest.raises(PermissionError):
            grants.require(db, s.editor, s.first, "voice", voice_id=s.voice)
        grants.require(db, s.editor, s.other, "voice", voice_id=s.voice)
        grants.require(db, s.guest, s.first, "voice", voice_id=s.voice)
        grants.require(db, s.editor, s.first, "voice", voice_id=personal)


def test_changes_require_authority_and_current_editor(story):
    s = story
    with connect(s.path) as db:
        db.execute("UPDATE memberships SET role = 'viewer' WHERE account_id = ?", (s.guest,))
        changes = db.total_changes
        for actor in (s.editor, s.singer, "0" * 32):
            with pytest.raises(PermissionError):
                grants.change(db, actor, s.first, account_id=s.editor, permission="offline", enabled=True)
        for target in (s.guest, s.owner, s.singer, "0" * 32):
            with pytest.raises(PermissionError):
                grants.change(db, s.owner, s.first, account_id=target, permission="offline", enabled=True)
            with pytest.raises(PermissionError):
                grants.change(
                    db, s.singer, s.first, account_id=target, permission="voice", voice_id=s.voice, enabled=True
                )
        for actor in (s.singer, s.guest, "0" * 32):
            with pytest.raises(PermissionError):
                grants.effective(db, actor, s.first)
        assert db.total_changes == changes


def test_live_grantor_status_and_membership_rechecked_before_use(story):
    s = story
    with connect(s.path) as db:
        copy = {"account_id": s.editor, "permission": "copy", "enabled": True}
        voice = {"account_id": s.editor, "permission": "voice", "voice_id": s.voice, "enabled": True}
        grants.change(db, s.owner, s.first, **copy)
        grants.change(db, s.singer, s.first, **voice)
        db.execute("UPDATE accounts SET kind = 'guest' WHERE id = ?", (s.editor,))
        db.execute("UPDATE media SET kind = 'audio' WHERE id = ?", (s.voice,))
        assert grants.effective(db, s.editor, s.first) == EMPTY
        with pytest.raises(PermissionError):
            grants.require(db, s.editor, s.first, "copy")
        db.execute("UPDATE accounts SET kind = 'full' WHERE id = ?", (s.editor,))
        db.execute("UPDATE projects SET owner_id = ? WHERE id = ?", (s.singer, s.first))
        db.execute("UPDATE media SET kind = 'voice', owner_id = ? WHERE id = ?", (s.owner, s.voice))
        assert grants.effective(db, s.editor, s.first) == EMPTY
        with pytest.raises(PermissionError):
            grants.require(db, s.editor, s.first, "voice", voice_id=s.voice)
        grants.change(db, s.singer, s.first, **copy)
        grants.change(db, s.owner, s.first, **voice)
        grants.require(db, s.editor, s.first, "copy")
        grants.require(db, s.editor, s.first, "voice", voice_id=s.voice)
        db.execute("UPDATE memberships SET role = 'listener' WHERE account_id = ?", (s.editor,))
        with pytest.raises(PermissionError):
            grants.require(db, s.editor, s.first, "voice", voice_id=s.voice)
        with pytest.raises(PermissionError):
            grants.require(db, s.editor, s.first, "copy")


def test_malformed_grants_and_interrupted_writes(story):
    s = story
    with pytest.raises(RuntimeError, match="interrupted"), connect(s.path) as db:
        changes = db.total_changes
        for permission, sample in (
            ("approve", None), ([], None), ("voice", None), ("voice", "raw-name"),
            ("copy", s.voice), ("offline", ""),
        ):
            with pytest.raises(ValueError):
                grants.change(
                    db, s.owner, s.first, account_id=s.editor, permission=permission, voice_id=sample, enabled=True
                )
            with pytest.raises(ValueError):
                grants.require(db, s.owner, s.first, permission, voice_id=sample)
        for value in (1, 0, "false", None):
            with pytest.raises(ValueError):
                grants.change(db, s.owner, s.first, account_id=s.editor, permission="offline", enabled=value)
        with pytest.raises(ValueError):
            grants.change(db, s.owner, s.first, account_id="", permission="offline", enabled=True)
        with pytest.raises(ValueError):
            grants.require(db, s.editor, [], "offline")
        assert db.total_changes == changes
        grants.change(db, s.owner, s.first, account_id=s.editor, permission="offline", enabled=True)
        grants.change(
            db, s.singer, s.first, account_id=s.editor, permission="voice", voice_id=s.voice, enabled=True
        )
        raise RuntimeError("interrupted")
    with connect(s.path) as db:
        assert grants.effective(db, s.editor, s.first) == EMPTY


def test_concurrent_retries_preserve_distinct_grants(story):
    s = story
    start = Barrier(4)

    def enable(permission):
        start.wait(timeout=5)
        with connect(s.path) as db:
            grants.change(db, s.owner, s.first, account_id=s.editor, permission=permission, enabled=True)

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(enable, (*PROJECT, "offline")))
    with connect(s.path) as db:
        assert grants.effective(db, s.editor, s.first) == {
            "approveMix": True, "offline": True, "copy": True, "voices": [],
        }
