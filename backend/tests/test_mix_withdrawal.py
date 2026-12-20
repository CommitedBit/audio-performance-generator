"""A withdrawal must retire exactly the observed publication and its pending replacements."""
from __future__ import annotations

import hashlib
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from test_mix_approvals import NEXT, OTHER, SECOND, SHA, TAG, WAV
from test_mix_approvals import studio as studio

from app import catalog, grants, mix_approvals


def _approve(db, s, project):
    key = mix_approvals.preview(db, s.owner, project, s.token, TAG, WAV)
    mix_approvals.approve(db, s.owner, project, s.token, key, TAG, SHA)
    return key


def test_tag_tracks_approval_identity_even_after_identical_republication(studio):
    s = studio
    with catalog.connect(s.path) as db:
        assert mix_approvals.approval_tag(db, s.project) is None
        first = _approve(db, s, s.project)
        tag = mix_approvals.approval_tag(db, s.project)
        assert tag == f'"mix-{hashlib.sha256(first.encode()).hexdigest()}"'
        second = _approve(db, s, s.project)
        assert mix_approvals.approval_tag(db, s.project) != tag
        with pytest.raises(mix_approvals.Conflict):
            mix_approvals.withdraw(db, s.owner, s.project, s.token, tag)
        assert mix_approvals.published(db, s.project) == (second, SHA)
        current = mix_approvals.approval_tag(db, s.project)
        mix_approvals.withdraw(db, s.owner, s.project, s.token, current)
        _approve(db, s, s.project)
        with pytest.raises(mix_approvals.Conflict):
            mix_approvals.withdraw(db, s.owner, s.project, s.token, current)
        assert mix_approvals.approval_tag(db, s.project) not in {None, tag, current}


def test_withdraw_only_this_project_without_loading_audio(studio):
    s = studio
    with catalog.connect(s.path) as db:
        _approve(db, s, s.project)
        other = _approve(db, s, s.other)
        untouched = mix_approvals.preview(db, s.owner, s.other, s.token, NEXT, OTHER)
        grants.change(db, s.owner, s.project, account_id=s.editor, permission="approveMix", enabled=True)
        pending = mix_approvals.preview(db, s.owner, s.project, s.token, NEXT, OTHER)
        mix_approvals.preview(db, s.editor, s.project, s.guest, NEXT, OTHER)
        grants.require(db, s.editor, s.project, "approveMix")

        def metadata_only(action, table, column, *unused):
            if action == sqlite3.SQLITE_READ and table in {"approved_mixes", "mix_previews"} and column == "wav":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(metadata_only)
        tag = mix_approvals.approval_tag(db, s.project)
        mix_approvals.withdraw(db, s.editor, s.project, s.guest, tag)
    with catalog.connect(s.path) as db:
        assert mix_approvals.approval_tag(db, s.project) is None
        assert mix_approvals.fetch_audio(db, s.project) is None
        assert mix_approvals.fetch_audio(db, s.other) == (other, SHA, WAV)
        assert [row[0] for row in db.execute("SELECT id FROM mix_previews")] == [untouched]
        with pytest.raises(mix_approvals.Conflict):
            mix_approvals.approve(db, s.owner, s.project, s.token, pending, NEXT, SECOND)
        for stale in (tag, None):
            with pytest.raises(mix_approvals.Conflict):
                mix_approvals.withdraw(db, s.editor, s.project, s.guest, stale)


def test_bad_tags_and_lost_identity_preserve_both_records(studio):
    s = studio
    with catalog.connect(s.path) as db:
        key = _approve(db, s, s.project)
        _approve(db, s, s.other)
        pending = mix_approvals.preview(db, s.owner, s.project, s.token, NEXT, OTHER)
        tag = mix_approvals.approval_tag(db, s.project)
        for wrong in (None, "*", TAG, SHA, key, tag.strip('"'), "W/" + tag, mix_approvals.approval_tag(db, s.other)):
            with pytest.raises(mix_approvals.Conflict):
                mix_approvals.withdraw(db, s.owner, s.project, s.token, wrong)
        with pytest.raises(mix_approvals.ExpiredSession):
            mix_approvals.withdraw(db, s.owner, s.project, s.guest, tag)
        db.execute("UPDATE sessions SET expires_at=1")
        with pytest.raises(mix_approvals.ExpiredSession):
            mix_approvals.withdraw(db, s.owner, s.project, s.token, tag)
        assert mix_approvals.published(db, s.project) == (key, SHA)
        assert db.execute("SELECT id FROM mix_previews").fetchone()[0] == pending


def test_withdrawal_commit_failure_preserves_the_previous_and_pending_mix(studio):
    s = studio
    with catalog.connect(s.path) as db:
        key = _approve(db, s, s.project)
        tag = mix_approvals.approval_tag(db, s.project)
        pending = mix_approvals.preview(db, s.owner, s.project, s.token, NEXT, OTHER)
    with pytest.raises(sqlite3.DatabaseError), catalog.connect(s.path) as db:
        mix_approvals.withdraw(db, s.owner, s.project, s.token, tag)
        assert mix_approvals.published(db, s.project) is None
        assert not db.execute("SELECT 1 FROM mix_previews").fetchone()
        db.set_authorizer(lambda action, name, *_: sqlite3.SQLITE_DENY if action == sqlite3.SQLITE_TRANSACTION
                          and name == "COMMIT" else sqlite3.SQLITE_OK)
    with catalog.connect(s.path) as db:
        assert mix_approvals.fetch_audio(db, s.project) == (key, SHA, WAV)
        assert mix_approvals.approval_tag(db, s.project) == tag
        mix_approvals.approve(db, s.owner, s.project, s.token, pending, NEXT, SECOND)
        assert mix_approvals.fetch_audio(db, s.project) == (pending, SECOND, OTHER)


def test_concurrent_replacement_and_withdrawal_have_one_winner(studio):
    s = studio
    with catalog.connect(s.path) as db:
        _approve(db, s, s.project)
        tag = mix_approvals.approval_tag(db, s.project)
        pending = mix_approvals.preview(db, s.owner, s.project, s.token, NEXT, OTHER)
    start = threading.Barrier(2, timeout=5)

    def race(action):
        start.wait()
        try:
            with catalog.connect(s.path) as db:
                if action == "withdraw":
                    mix_approvals.withdraw(db, s.owner, s.project, s.device, tag)
                else:
                    mix_approvals.approve(db, s.owner, s.project, s.token, pending, NEXT, SECOND)
        except mix_approvals.Conflict:
            return None
        return action

    with ThreadPoolExecutor(max_workers=2) as pool:
        winner, = filter(None, pool.map(race, ("replace", "withdraw")))
    with catalog.connect(s.path, read_only=True) as db:
        expected = (pending, SECOND, OTHER) if winner == "replace" else None
        assert mix_approvals.fetch_audio(db, s.project) == expected
        assert not db.execute("SELECT 1 FROM mix_previews").fetchone()
