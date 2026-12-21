"""A project view advertises only the digest of its currently approved performance."""
from __future__ import annotations

import hashlib
import sqlite3

import pytest
from test_mix_approvals import NEXT, OTHER, SHA, TAG, WAV
from test_mix_approvals import studio as studio

from app import catalog, mix_approvals, project_access, records, roles


def _approve(db, s):
    key = mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
    mix_approvals.approve(db, s.owner, s.project, s.token, key, TAG, SHA)
    return key


def _view(db, actor, project):
    return project_access.command(db, actor, project, "access", None)


def test_access_projects_only_the_approved_digest_for_each_role(studio):
    s = studio
    with catalog.connect(s.path) as db:
        actors = {"owner": s.owner, "editor": s.editor}
        for role in ("viewer", "listener"):
            actors[role] = records.create_account(db, role, kind="guest")
            db.execute("INSERT INTO memberships VALUES (?,?,?)", (s.project, actors[role], role))
        _approve(db, s)
        mix_approvals.preview(db, s.owner, s.project, s.token, NEXT, OTHER)
        for role, actor in actors.items():
            view = _view(db, actor, s.project)
            assert view["mix"] == {"sha256": SHA}
            assert view["role"] == role and view["actions"] == roles.actions(role)
        assert _view(db, actors["listener"], s.project) == {
            "id": s.project, "title": "Harbor", "role": "listener", "actions": ["listen"], "mix": {"sha256": SHA},
        }
        with pytest.raises(PermissionError):
            _view(db, actors["listener"], s.other)


def test_preview_is_never_an_audio_source_and_approval_is_project_scoped(studio):
    s = studio
    with catalog.connect(s.path) as db:
        mix_approvals.preview(db, s.owner, s.project, s.token, TAG, WAV)
        assert _view(db, s.owner, s.project)["mix"] is None
        assert mix_approvals.published(db, s.project) is None
        assert mix_approvals.fetch_audio(db, s.project) is None
        key = _approve(db, s)
        mix_approvals.preview(db, s.owner, s.project, s.token, NEXT, OTHER)
    with catalog.connect(s.path, read_only=True) as db:
        assert mix_approvals.published(db, s.other) is None
        assert mix_approvals.fetch_audio(db, s.other) is None
        assert mix_approvals.published(db, s.project) == (key, SHA)
        assert mix_approvals.fetch_audio(db, s.project) == (key, SHA, WAV)


def test_listener_poll_never_reads_audio_private_data_or_the_timeline(studio):
    s = studio
    with catalog.connect(s.path) as db:
        key = _approve(db, s)
        db.execute("UPDATE memberships SET role='listener'")

        def forbid_private(action, table, column, *unused):
            if action == sqlite3.SQLITE_READ and (
                table in {"mix_previews", "story_documents", "track_names", "media", "drafts"}
                or (table == "approved_mixes" and column in {"wav", "actor_id"})
            ):
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(forbid_private)
        assert _view(db, s.editor, s.project)["mix"] == {"sha256": SHA}
        assert mix_approvals.published(db, s.project) == (key, SHA)


def test_delivery_requires_canonical_audio_even_if_the_hash_matches():
    assert mix_approvals.verify_audio(WAV, SHA) is None
    with pytest.raises(catalog.CatalogError):
        mix_approvals.verify_audio(OTHER, SHA)
    for wav in (WAV[:-4], WAV + b"tail", WAV[:22] + b"\x01" + WAV[23:]):
        with pytest.raises(catalog.CatalogError):
            mix_approvals.verify_audio(wav, hashlib.sha256(wav).hexdigest())


def test_parked_approval_stays_private_until_upgrade(studio):
    s = studio
    with catalog.connect(s.path) as db:
        key = _approve(db, s)
    catalog.migrate(s.path, 16)
    with catalog.connect(s.path) as db:
        assert _view(db, s.editor, s.project)["mix"] is None
        assert mix_approvals.published(db, s.project) is None
        assert mix_approvals.fetch_audio(db, s.project) is None
    catalog.migrate(s.path)
    with catalog.connect(s.path) as db:
        assert mix_approvals.published(db, s.project) == (key, SHA)


@pytest.mark.parametrize("column", ["version", "id", "sha256"])
def test_bad_metadata_never_becomes_public_or_blocks_revocation(studio, column):
    s = studio
    with catalog.connect(s.path) as db:
        _approve(db, s)
        db.execute("PRAGMA ignore_check_constraints=ON")
        db.execute(f"UPDATE approved_mixes SET {column}='broken'")
        db.execute("PRAGMA ignore_check_constraints=OFF")
        with pytest.raises(catalog.CatalogError):
            mix_approvals.published(db, s.project)
        with pytest.raises(catalog.CatalogError):
            mix_approvals.fetch_audio(db, s.project)
        result = project_access.command(db, s.owner, s.project, "members", {
            "accountId": s.editor, "previousRole": "editor", "role": "remove",
        })
        assert result["mix"] is None and result["members"] == []
    with catalog.connect(s.path, read_only=True) as db, pytest.raises(PermissionError):
        _view(db, s.editor, s.project)


def test_unreadable_version_cannot_roll_back_removal(studio):
    s = studio
    with catalog.connect(s.path) as db:
        _approve(db, s)
        db.execute("UPDATE approved_mixes SET version=CAST(x'FF' AS TEXT)")
        result = project_access.command(db, s.owner, s.project, "members", {
            "accountId": s.editor, "previousRole": "editor", "role": "remove",
        })
        assert result["mix"] is None
    with catalog.connect(s.path) as db, pytest.raises(PermissionError):
        _view(db, s.editor, s.project)
